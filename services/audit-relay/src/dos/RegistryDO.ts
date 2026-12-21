import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { auditRegistryNs, auditStreamNs } from '../env';
import { ARCHIVE_PREFIX } from '../relay/archive';
import { errorName } from '../relay/error-name';
import { getVerifierDOStub } from './VerifierDO';

/** One exact hourly part of a day, checkpointed before its Axiom forward. */
export type DailyPartEntry = { key: string; digest: string; events: number; posted: boolean };

/** One exact 5-minute slice of a dense hour, checkpointed before the next slice starts. */
export type HourlySliceEntry = { key: string; digest: string; events: number; posted: boolean };

/** A dense hour being assembled slice by slice across runs, within each run's request budget. */
export type HourlyProgress = {
  hourStart: string;
  slices: Record<string, HourlySliceEntry>;
  /** Permanently failed slices: ISO slice starts, never auto-cleared. */
  gaps: string[];
};

/** A day being assembled from exact, resumable hour part keys. */
export type DailyProgress = {
  day: string;
  hours: Record<string, DailyPartEntry>;
  gaps: string[];
  /** Per-hour slice progress for dense hours, keyed by the two-digit hour label. */
  hourSlices?: Record<string, HourlyProgress>;
};

/** How far the scheduled Infisical audit exporter has written, as ISO window starts. */
export type InfisicalAuditCursor = {
  /** Last hourly window fully delivered (contiguous R2 + Axiom receipt). */
  hourlyThrough: string | null;
  /** Last hourly window scanned, which may be past an undelivered gap. */
  hourlyScannedThrough: string | null;
  /** The first hourly window ever attempted; persisted before delivery. */
  hourlyAnchor: string | null;
  /** Last daily window fully delivered (a manifest with no gaps). */
  dailyThrough: string | null;
  /** Last daily window scanned, which may be past an incomplete day. */
  dailyScannedThrough: string | null;
  /** The first daily window ever attempted; persisted before delivery. */
  dailyAnchor: string | null;
  /** The last Axiom-delivered digest per archive key, so reconciliation never re-posts. */
  axiomDigests: Record<string, string>;
  /** A day being assembled from exact, resumable hour part keys. */
  dailyProgress: DailyProgress | null;
  /** Consecutive budget deferrals of the oldest hourly window. */
  hourlyDeferredAttempts: number;
  /** Consecutive no-progress budget deferrals of the oldest daily window. */
  dailyDeferredAttempts?: number;
  /** An hourly R2 object written but not yet confirmed by Axiom. */
  pendingHourly: { hourStart: string; key: string; digest: string } | null;
  /** Permanent operator-attention gaps: ISO hour starts, never auto-cleared. */
  hourlyGaps: string[];
  /** Permanent operator-attention gaps: `YYYY-MM-DD` days, never auto-cleared. */
  dailyGaps: string[];
  /** Permanently failed hours inside `dailyGaps` days: ISO hour starts. */
  dailyGappedHours: string[];
  /** A dense hour being assembled from exact, resumable slice keys. */
  hourlyProgress: HourlyProgress | null;
  /** Permanent operator-attention slice gaps inside archived hours: ISO slice starts. */
  hourlySliceGaps: string[];
};

const INFISICAL_AUDIT_CURSOR = 'infisical-audit:cursor';

/**
 * The most out-of-order ack ranges one stream may park ahead of its watermark. A stream that
 * jumps past this is a delivery reordering the queue must retry later, never a receipt this
 * durable object may silently discard: dropping one would let the consumer ack a batch whose
 * watermark note never landed.
 */
const MAX_AHEAD_RANGES = 64;

/** The 744 h delete-proof window a rollout baseline must outlive before it is trusted. */
export const ROLLOUT_BASELINE_WARMUP_MS = 744 * 60 * 60 * 1000;

/**
 * How long a folded content receipt is kept: once its range sits at or below the ack
 * watermark and its `ackedAt` is older than this (744 h), the receipt is pruned. This
 * bounds the singleton registry's `axiom_receipt:<stream>:` storage, which otherwise
 * grows by one key per acked batch forever.
 */
export const RECEIPT_RETENTION_MS = ROLLOUT_BASELINE_WARMUP_MS;

/** Receipts one `noteAxiomAcked` call may inspect while pruning, so the scan stays bounded. */
const RECEIPT_PRUNE_SCAN_LIMIT = 64;

/** Keys read per bounded custody-inventory storage listing page. */
export const CUSTODY_LIST_PAGE_SIZE = 256;

/** Maximum pages one custody-inventory storage listing may scan before failing closed. */
export const CUSTODY_LIST_MAX_PAGES = 50;

/** Minimum elapsed ack-clock time between per-stream receipt prune passes. */
export const RECEIPT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/** New receipts one stream may accumulate before forcing a prune pass, below the scan limit. */
export const RECEIPT_PRUNE_ACK_INTERVAL = RECEIPT_PRUNE_SCAN_LIMIT / 2;

/**
 * Per-stream Axiom ingestion watermark: contiguous `through`, plus ahead ranges.
 * `baselineSeq`/`baselineAt` record a one-time rollout seed for a pre-existing stream:
 * sequences at or below the baseline predate ack tracking, so they are trusted only
 * once the baseline is a full 744 h old (by then every pre-rollout batch has aged out
 * of the delete-proof window and everything inside it carries an ack receipt).
 */
type AxiomAckState = {
  through: number;
  ahead: [number, number][];
  baselineSeq: number;
  baselineAt: number;
  baselineSeeded: boolean;
  /** Ack-clock of the last receipt prune pass; absent on rows never pruned yet. */
  lastPruneAt?: number;
  /** New receipts written since the last prune pass. */
  acksSincePrune?: number;
};

/** The per-stream receipt prune clock, kept outside an unmaterialized ack row. */
type ReceiptPruneThrottle = { lastPruneAt?: number; acksSincePrune?: number };

type AckPruneRequest = { through: number; now: number };

/** Merges deferred prune requests for one stream without losing the furthest fold/clock. */
function mergePruneRequest(
  existing: AckPruneRequest | undefined,
  next: AckPruneRequest
): AckPruneRequest {
  if (existing === undefined) return next;
  return {
    through: Math.max(existing.through, next.through),
    now: Math.max(existing.now, next.now),
  };
}

type AckStoreResult =
  | { outcome: 'conflict' | 'overflow' }
  | { outcome: 'ok'; prune: AckPruneRequest | undefined };

function pruneThrottleKey(stream: string): string {
  return `axiom_receipt_prune_throttle:${stream}`;
}

/** The content receipt for one acked range: the canonical digest and archive key Axiom proved. */
export type AxiomAckReceipt = { digest: string; key: string; ackedAt: number };

/** One ack to persist through `noteAxiomAckedBatch`. */
export type AxiomAckBatchEntry = {
  stream: string;
  fromSeq: number;
  toSeq: number;
  receipt?: AxiomAckReceipt;
};

/** Per-entry result of `noteAxiomAckedBatch`, at the entry's original input index. */
export type AxiomAckBatchResult =
  | { outcome: 'ok' }
  | { outcome: 'conflict' }
  | { outcome: 'overflow' }
  | { outcome: 'error'; error: string };

function isValidAckRange(fromSeq: number, toSeq: number): boolean {
  return (
    Number.isSafeInteger(fromSeq) && Number.isSafeInteger(toSeq) && fromSeq >= 1 && toSeq >= fromSeq
  );
}

function assertValidAckReceipt(receipt: AxiomAckReceipt): void {
  if (
    typeof receipt.digest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(receipt.digest) ||
    typeof receipt.key !== 'string' ||
    receipt.key === '' ||
    typeof receipt.ackedAt !== 'number' ||
    !Number.isFinite(receipt.ackedAt)
  ) {
    throw new TypeError('invalid axiom ack receipt');
  }
}

/**
 * A range was already acked with a different content digest. Thrown inside the ack's
 * transaction, so neither the watermark fold nor the stored receipt changes: the caller must
 * quarantine the conflicting delivery instead of acking it as a duplicate.
 */
export class AckConflictError extends Error {
  constructor(
    readonly stream: string,
    readonly fromSeq: number,
    readonly toSeq: number
  ) {
    super(`axiom ack conflict for ${stream} ${fromSeq}..${toSeq}`);
    this.name = 'AckConflictError';
  }
}

/**
 * Notes one Axiom-acked batch in the registry. Failures PROPAGATE: the caller must not
 * settle the delivery while its ack receipt is unpersisted — the queue retries the
 * batch (R2 create-only + Axiom at-least-once make that safe) until the note lands.
 */
export async function noteAxiomAcked(
  env: Pick<Env, 'AUDIT_REGISTRY' | 'AUDIT_DO_JURISDICTION'>,
  stream: string,
  fromSeq: number,
  toSeq: number,
  receipt?: AxiomAckReceipt
): Promise<void> {
  const outcome = await getRegistryDOStub(env).noteAxiomAcked(stream, fromSeq, toSeq, receipt);
  if (outcome === 'conflict') {
    throw new AckConflictError(stream, fromSeq, toSeq);
  }
  if (outcome !== 'ok') {
    throw new Error('unexpected noteAxiomAcked outcome');
  }
}

/**
 * Notes a whole queue delivery's Axiom-acked batches in one RegistryDO RPC. Per-entry outcomes
 * are returned at the original input indices; transport failures propagate so the queue retries.
 */
export async function noteAxiomAckedBatch(
  env: Pick<Env, 'AUDIT_REGISTRY' | 'AUDIT_DO_JURISDICTION'>,
  entries: readonly AxiomAckBatchEntry[]
): Promise<AxiomAckBatchResult[]> {
  return getRegistryDOStub(env).noteAxiomAckedBatch(entries);
}

/**
 * Records `stream` in the registry's durable custody inventory, so the delete-gate sweep
 * visits a stream that holds only DO rows (no R2 object and no legacy head yet) instead of
 * reporting it clean by omission.
 */
export async function noteCustodyStream(
  env: Pick<Env, 'AUDIT_REGISTRY' | 'AUDIT_DO_JURISDICTION'>,
  stream: string
): Promise<void> {
  await getRegistryDOStub(env).noteCustodyStream(stream);
}

/** Folds acked ranges into a contiguous watermark, merging overlaps; pure and total. */
function foldAck(
  through: number,
  ranges: readonly [number, number][]
): { through: number; ahead: [number, number][] } {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const ahead: [number, number][] = [];
  for (const [from, to] of sorted) {
    if (from <= through + 1) {
      through = Math.max(through, to);
    } else {
      const last = ahead[ahead.length - 1];
      if (last !== undefined && from <= last[1] + 1) last[1] = Math.max(last[1], to);
      else ahead.push([from, to]);
    }
  }
  return { through, ahead };
}

/** The old registry's last archived sequence seeds the read-only hole check. */
export class RegistryDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.legacyFloor);
    retryable(this.prototype.legacyHead);
    retryable(this.prototype.stsBundleCustody);
    retryable(this.prototype.noteCustodyStream);
    retryable(this.prototype.noteAxiomAcked);
    retryable(this.prototype.noteAxiomAckedBatch);
    retryable(this.prototype.readInfisicalAuditCursor);
    /* oxlint-enable typescript/unbound-method */
  }

  async legacyHead(stream: string): Promise<number | undefined> {
    return (await this.ctx.storage.get<{ seq: number }>(`head:${stream}`))?.seq;
  }

  async legacyFloor(stream: string): Promise<number> {
    const [head, verifierFloor] = await Promise.all([
      this.legacyHead(stream),
      getVerifierDOStub(this.env, stream).legacyFloor(),
    ]);
    return Math.max(head ?? 0, verifierFloor);
  }

  /** Adds `stream` to the durable custody inventory the delete-gate sweep enumerates. */
  async noteCustodyStream(stream: string): Promise<void> {
    if (typeof stream !== 'string' || stream === '' || stream.length > 512) return;
    await this.ctx.storage.put(`custody_stream:${stream}`, true);
  }

  /**
   * Lists every storage key under `prefix` using bounded pages. One extra key per page
   * proves whether another page exists; scanning past the page cap throws rather than
   * reporting partial custody totals.
   */
  async #listCustodyKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let startAfter: string | undefined;
    for (let page = 0; page < CUSTODY_LIST_MAX_PAGES; page += 1) {
      const listed = await this.ctx.storage.list({
        prefix: `${prefix}sts:`,
        limit: CUSTODY_LIST_PAGE_SIZE + 1,
        ...(startAfter === undefined ? {} : { startAfter }),
      });
      const entries = [...listed.keys()];
      const hasMore = entries.length > CUSTODY_LIST_PAGE_SIZE;
      const scanned = hasMore ? entries.slice(0, CUSTODY_LIST_PAGE_SIZE) : entries;
      keys.push(...scanned);
      if (!hasMore) return keys;
      startAfter = scanned[scanned.length - 1];
      if (page === CUSTODY_LIST_MAX_PAGES - 1) {
        throw new Error(`custody storage listing truncated for prefix ${prefix}sts:`);
      }
    }
    return keys;
  }

  /**
   * Records that Axiom has ingested `stream`'s batch `[fromSeq, toSeq]` (called only
   * after its HTTP 200). The contiguous watermark advances only across gap-free ranges;
   * out-of-order acks wait in `ahead`. A receipt that would overflow the `ahead` cap
   * throws so the queue retries the batch once an earlier ack closes a gap: the ack is
   * never settled with its receipt discarded. The watermark seeds at the stream's
   * verified legacy floor (0 for direct-era streams) and only ever advances across
   * gap-free ranges: a first ack for [10, 12] on a floor-0 stream leaves `through` at
   * 0 (custody stays pending) until [1, 9] is acked. It never seeds from the acked
   * batch itself.
   */
  async noteAxiomAcked(
    stream: string,
    fromSeq: number,
    toSeq: number,
    receipt?: AxiomAckReceipt
  ): Promise<'ok' | 'conflict'> {
    if (!isValidAckRange(fromSeq, toSeq)) {
      return 'ok';
    }
    if (receipt !== undefined) assertValidAckReceipt(receipt);
    const key = `axiom_acked:${stream}`;
    const throttleKey = pruneThrottleKey(stream);
    const existing = this.ctx.storage.kv.get<AxiomAckState>(key);
    // The prune clock is the incoming receipt's own ack time (when a caller supplies
    // one, as every direct delivery does); a fold-only legacy call prunes by wall clock.
    const now = receipt?.ackedAt ?? Date.now();
    const storeAck = (floor: number, cached?: AxiomAckState): AckStoreResult => {
      const kv = this.ctx.storage.kv;
      // The content receipt is checked and written in this same turn as the fold: a range
      // already acked with other content returns 'conflict' before any write, so the watermark
      // and the original receipt both stay exactly as they were. Legacy callers pass no receipt
      // and keep the fold-only behaviour.
      const receiptKey =
        receipt === undefined ? null : `axiom_receipt:${stream}:${fromSeq}:${toSeq}`;
      const existingReceipt = receiptKey === null ? undefined : kv.get<AxiomAckReceipt>(receiptKey);
      if (
        receipt !== undefined &&
        existingReceipt !== undefined &&
        existingReceipt.digest !== receipt.digest
      ) {
        return { outcome: 'conflict' };
      }
      const stored = cached ?? kv.get<AxiomAckState>(key);
      const separateThrottle =
        stored === undefined ? kv.get<ReceiptPruneThrottle>(throttleKey) : undefined;
      const current = stored ?? {
        through: floor,
        ahead: [],
        baselineSeq: floor,
        baselineAt: 0,
        baselineSeeded: false,
      };
      const writeReceipt = (): void => {
        if (receipt !== undefined && receiptKey !== null && existingReceipt === undefined) {
          kv.put(receiptKey, {
            digest: receipt.digest,
            key: receipt.key,
            ackedAt: receipt.ackedAt,
          });
        }
      };
      const wroteReceipt = receipt !== undefined && existingReceipt === undefined;
      const priorLastPruneAt =
        stored !== undefined ? stored.lastPruneAt : separateThrottle?.lastPruneAt;
      const priorAcksSincePrune =
        stored !== undefined
          ? (stored.acksSincePrune ?? 0)
          : (separateThrottle?.acksSincePrune ?? 0);
      const acksSincePrune = priorAcksSincePrune + (wroteReceipt ? 1 : 0);
      const pruneDue =
        priorLastPruneAt === undefined ||
        now - priorLastPruneAt >= RECEIPT_PRUNE_INTERVAL_MS ||
        acksSincePrune >= RECEIPT_PRUNE_ACK_INTERVAL;
      // Advance the clock only after a prune pass succeeds: a failed pass leaves the
      // stream due so the next ack retries instead of suppressing it until the interval.
      const pruneState = { lastPruneAt: priorLastPruneAt, acksSincePrune };
      const pruneResult = (through: number): AckStoreResult => ({
        outcome: 'ok',
        prune: pruneDue ? { through, now } : undefined,
      });
      const startThrough = Math.max(current.through, floor);
      if (toSeq <= startThrough && current.ahead.length === 0) {
        writeReceipt();
        if (stored !== undefined) {
          if (
            current.lastPruneAt !== pruneState.lastPruneAt ||
            (current.acksSincePrune ?? 0) !== pruneState.acksSincePrune
          ) {
            kv.put(key, { ...current, ...pruneState });
          }
        } else if (
          separateThrottle === undefined ||
          separateThrottle.lastPruneAt !== pruneState.lastPruneAt ||
          (separateThrottle.acksSincePrune ?? 0) !== pruneState.acksSincePrune
        ) {
          // Below-floor acks do not materialize an ack row, so their prune clock lives
          // in its own key and still throttles repeated legacy deliveries.
          kv.put(throttleKey, pruneState);
        }
        return pruneResult(startThrough);
      }
      const { through, ahead } = foldAck(startThrough, [
        ...current.ahead,
        [fromSeq, toSeq] as [number, number],
      ]);
      if (ahead.length > MAX_AHEAD_RANGES) return { outcome: 'overflow' };
      writeReceipt();
      // Real receipts reaching the baseline retire the warm-up immediately: the whole
      // pre-rollout range is now proven by receipts, not by age.
      const baselineSeq = current.baselineSeq ?? floor;
      const baselineReached = current.baselineSeeded && through >= baselineSeq;
      kv.put(key, {
        through,
        ahead,
        baselineSeq: baselineReached ? 0 : baselineSeq,
        baselineAt: baselineReached ? 0 : (current.baselineAt ?? 0),
        baselineSeeded: current.baselineSeeded ?? false,
        ...pruneState,
      });
      if (separateThrottle !== undefined) {
        // The row now carries the migrated clock, so the standalone throttle is obsolete.
        kv.delete(throttleKey);
      }
      return pruneResult(through);
    };

    const prune = (stored: AckStoreResult): void => {
      if (stored.outcome !== 'ok' || stored.prune === undefined) return;
      this.#applyPruneRequest(stream, stored.prune);
    };
    if (existing !== undefined) {
      const stored = this.ctx.storage.transactionSync(() => storeAck(0, existing));
      if (stored.outcome !== 'overflow') {
        prune(stored);
        return stored.outcome;
      }
    }
    // A newer floor can free space. Re-read the row in the transaction after the RPC.
    const floor = await this.legacyFloor(stream);
    const stored = this.ctx.storage.transactionSync(() => storeAck(floor));
    if (stored.outcome === 'overflow') throw new Error('axiom ack ahead buffer full');
    prune(stored);
    return stored.outcome;
  }

  /**
   * Batched form of `noteAxiomAcked` for one queue delivery. Hot-path entries (streams that
   * already have an `axiom_acked:<stream>` row) commit in one synchronous transaction, updating
   * each stream's watermark row at most once. Entries for new streams and entries whose ahead
   * buffer overflowed are resolved in a second pass with one deduplicated `legacyFloor` call per
   * stream, and all resolved streams commit in one more synchronous transaction. Receipt pruning
   * runs at most once per due stream after commit and never rejects an already-committed ack.
   */
  async noteAxiomAckedBatch(
    entries: readonly AxiomAckBatchEntry[]
  ): Promise<AxiomAckBatchResult[]> {
    const outcomes: AxiomAckBatchResult[] = entries.map(() => ({ outcome: 'ok' }));
    if (entries.length === 0) return outcomes;

    const valid: { index: number; entry: AxiomAckBatchEntry }[] = [];
    for (const [index, entry] of entries.entries()) {
      if (!isValidAckRange(entry.fromSeq, entry.toSeq)) continue;
      if (entry.receipt !== undefined) assertValidAckReceipt(entry.receipt);
      valid.push({ index, entry });
    }
    if (valid.length === 0) return outcomes;

    const kv = this.ctx.storage.kv;
    const hot = new Map<string, { index: number; entry: AxiomAckBatchEntry }[]>();
    const cold = new Map<string, { index: number; entry: AxiomAckBatchEntry }[]>();
    for (const item of valid) {
      const target =
        kv.get<AxiomAckState>(`axiom_acked:${item.entry.stream}`) !== undefined ? hot : cold;
      const group = target.get(item.entry.stream);
      if (group === undefined) target.set(item.entry.stream, [item]);
      else group.push(item);
    }

    const pruneRequests = new Map<string, AckPruneRequest>();

    const processGroups = (
      groups: Map<string, { index: number; entry: AxiomAckBatchEntry }[]>,
      floorFor: (stream: string) => number
    ): void => {
      const receiptCache = new Map<string, AxiomAckReceipt | undefined>();
      const readReceipt = (receiptKey: string): AxiomAckReceipt | undefined => {
        if (receiptCache.has(receiptKey)) return receiptCache.get(receiptKey);
        const value = kv.get<AxiomAckReceipt>(receiptKey);
        receiptCache.set(receiptKey, value);
        return value;
      };
      for (const [stream, items] of groups) {
        const key = `axiom_acked:${stream}`;
        const throttleKey = pruneThrottleKey(stream);
        const floor = floorFor(stream);
        let stored = kv.get<AxiomAckState>(key);
        let separateThrottle =
          stored === undefined ? kv.get<ReceiptPruneThrottle>(throttleKey) : undefined;
        let rowDirty = false;
        let throttleDirty = false;
        let deleteThrottle = false;
        let pruneDueAny = false;
        let pruneNow = 0;
        let lastThrough: number | undefined;

        const ordered = [...items].sort(
          (left, right) => left.entry.fromSeq - right.entry.fromSeq || left.index - right.index
        );
        for (const { index, entry } of ordered) {
          const { fromSeq, toSeq, receipt } = entry;
          const receiptKey =
            receipt === undefined ? null : `axiom_receipt:${stream}:${fromSeq}:${toSeq}`;
          const existingReceipt = receiptKey === null ? undefined : readReceipt(receiptKey);
          if (
            receipt !== undefined &&
            existingReceipt !== undefined &&
            existingReceipt.digest !== receipt.digest
          ) {
            outcomes[index] = { outcome: 'conflict' };
            continue;
          }
          const wroteReceipt = receipt !== undefined && existingReceipt === undefined;
          const commitReceipt = (): void => {
            if (!wroteReceipt || receipt === undefined || receiptKey === null) return;
            const storedReceipt: AxiomAckReceipt = {
              digest: receipt.digest,
              key: receipt.key,
              ackedAt: receipt.ackedAt,
            };
            kv.put(receiptKey, storedReceipt);
            receiptCache.set(receiptKey, storedReceipt);
          };

          const now = receipt?.ackedAt ?? Date.now();
          const priorLastPruneAt =
            stored !== undefined ? stored.lastPruneAt : separateThrottle?.lastPruneAt;
          const priorAcksSincePrune =
            stored !== undefined
              ? (stored.acksSincePrune ?? 0)
              : (separateThrottle?.acksSincePrune ?? 0);
          const acksSincePrune = priorAcksSincePrune + (wroteReceipt ? 1 : 0);
          const pruneDue =
            priorLastPruneAt === undefined ||
            now - priorLastPruneAt >= RECEIPT_PRUNE_INTERVAL_MS ||
            acksSincePrune >= RECEIPT_PRUNE_ACK_INTERVAL;
          const pruneState = { lastPruneAt: priorLastPruneAt, acksSincePrune };
          const current = stored ?? {
            through: floor,
            ahead: [],
            baselineSeq: floor,
            baselineAt: 0,
            baselineSeeded: false,
          };
          const startThrough = Math.max(current.through, floor);
          if (toSeq <= startThrough && current.ahead.length === 0) {
            commitReceipt();
            if (stored !== undefined) {
              if (
                stored.lastPruneAt !== pruneState.lastPruneAt ||
                (stored.acksSincePrune ?? 0) !== pruneState.acksSincePrune
              ) {
                stored = { ...stored, ...pruneState };
                rowDirty = true;
              }
            } else if (
              separateThrottle === undefined ||
              separateThrottle.lastPruneAt !== pruneState.lastPruneAt ||
              (separateThrottle.acksSincePrune ?? 0) !== pruneState.acksSincePrune
            ) {
              separateThrottle = pruneState;
              throttleDirty = true;
            }
            lastThrough = startThrough;
            if (pruneDue) {
              pruneNow = pruneDueAny ? Math.max(pruneNow, now) : now;
              pruneDueAny = true;
            }
            outcomes[index] = { outcome: 'ok' };
            continue;
          }
          const { through, ahead } = foldAck(startThrough, [
            ...current.ahead,
            [fromSeq, toSeq] as [number, number],
          ]);
          if (ahead.length > MAX_AHEAD_RANGES) {
            outcomes[index] = { outcome: 'overflow' };
            continue;
          }
          commitReceipt();
          const baselineSeq = current.baselineSeq ?? floor;
          const baselineReached = current.baselineSeeded && through >= baselineSeq;
          stored = {
            through,
            ahead,
            baselineSeq: baselineReached ? 0 : baselineSeq,
            baselineAt: baselineReached ? 0 : (current.baselineAt ?? 0),
            baselineSeeded: current.baselineSeeded ?? false,
            ...pruneState,
          };
          rowDirty = true;
          if (separateThrottle !== undefined) {
            separateThrottle = undefined;
            deleteThrottle = true;
            throttleDirty = false;
          }
          lastThrough = through;
          if (pruneDue) {
            pruneNow = pruneDueAny ? Math.max(pruneNow, now) : now;
            pruneDueAny = true;
          }
          outcomes[index] = { outcome: 'ok' };
        }
        if (rowDirty && stored !== undefined) kv.put(key, stored);
        if (deleteThrottle) kv.delete(throttleKey);
        else if (throttleDirty && separateThrottle !== undefined) {
          kv.put(throttleKey, separateThrottle);
        }
        if (pruneDueAny && lastThrough !== undefined) {
          pruneRequests.set(
            stream,
            mergePruneRequest(pruneRequests.get(stream), {
              through: lastThrough,
              now: pruneNow,
            })
          );
        }
      }
    };

    if (hot.size > 0) {
      this.ctx.storage.transactionSync(() => processGroups(hot, () => 0));
    }

    const pending = new Map<string, { index: number; entry: AxiomAckBatchEntry }[]>();
    for (const [stream, items] of cold) pending.set(stream, [...items]);
    for (const item of valid) {
      if (outcomes[item.index]?.outcome === 'overflow') {
        const group = pending.get(item.entry.stream);
        if (group === undefined) pending.set(item.entry.stream, [item]);
        else group.push(item);
      }
    }

    if (pending.size > 0) {
      const streams = [...pending.keys()];
      const floorResults = await Promise.allSettled(
        streams.map(stream => this.legacyFloor(stream))
      );
      const resolved = new Map<string, { index: number; entry: AxiomAckBatchEntry }[]>();
      const floors = new Map<string, number>();
      for (const [index, stream] of streams.entries()) {
        const items = pending.get(stream);
        if (items === undefined) continue;
        const result = floorResults[index];
        if (result === undefined) {
          for (const item of items) {
            outcomes[item.index] = { outcome: 'error', error: 'missing floor result' };
          }
          continue;
        }
        if (result.status === 'rejected') {
          const message = errorName(result.reason);
          for (const item of items) {
            outcomes[item.index] = { outcome: 'error', error: message };
          }
          continue;
        }
        resolved.set(stream, items);
        floors.set(stream, result.value);
      }
      if (resolved.size > 0) {
        this.ctx.storage.transactionSync(() =>
          processGroups(resolved, stream => floors.get(stream) ?? 0)
        );
      }
    }

    for (const [stream, request] of pruneRequests) {
      this.#applyPruneRequest(stream, request);
    }
    return outcomes;
  }

  /**
   * One bounded receipt prune pass, decoupled from the ack fold transaction: up to
   * RECEIPT_PRUNE_SCAN_LIMIT of the stream's receipts (rotating past a stored cursor
   * so later slices are reached on later passes) whose range has folded
   * (`toSeq <= foldedThrough`) and whose ack is older than the retention window are
   * deleted. Ahead receipts and recent receipts are never touched.
   */
  #pruneExpiredReceipts(stream: string, foldedThrough: number, now: number): void {
    this.ctx.storage.transactionSync(() => {
      const kv = this.ctx.storage.kv;
      const prefix = `axiom_receipt:${stream}:`;
      const cursorKey = `axiom_receipt_prune_cursor:${stream}`;
      const cursor = kv.get<string>(cursorKey);
      // One extra entry proves whether a next page exists: a scan landing exactly on
      // the lexicographically last key must not leave a stale cursor behind.
      const listed = [
        ...kv.list<AxiomAckReceipt>({
          prefix,
          limit: RECEIPT_PRUNE_SCAN_LIMIT + 1,
          ...(cursor === undefined ? {} : { startAfter: cursor }),
        }),
      ];
      const hasMore = listed.length > RECEIPT_PRUNE_SCAN_LIMIT;
      const scanned = hasMore ? listed.slice(0, RECEIPT_PRUNE_SCAN_LIMIT) : listed;
      if (scanned.length === 0) {
        // The cursor sits on (or past) the lexicographically last receipt key:
        // clear it so the next pass rescans from the beginning instead of stalling.
        if (cursor !== undefined) kv.delete(cursorKey);
        return;
      }
      const cutoff = now - RECEIPT_RETENTION_MS;
      for (const [storedKey, stored] of scanned) {
        const suffix = storedKey.slice(prefix.length);
        const storedToSeq = Number(suffix.slice(suffix.lastIndexOf(':') + 1));
        if (
          Number.isSafeInteger(storedToSeq) &&
          storedToSeq <= foldedThrough &&
          typeof stored?.ackedAt === 'number' &&
          stored.ackedAt < cutoff
        ) {
          kv.delete(storedKey);
        }
      }
      const lastScanned = scanned[scanned.length - 1]?.[0];
      if (hasMore && lastScanned !== undefined) {
        kv.put(cursorKey, lastScanned);
      } else {
        kv.delete(cursorKey);
      }
    });
  }

  /**
   * Runs bounded prune passes until the stream's receipt backlog is accounted for, then
   * advances the prune clock only after each pass that scanned the receipts succeeded.
   */
  #applyPruneRequest(stream: string, request: AckPruneRequest): void {
    try {
      for (;;) {
        const stored = this.ctx.storage.kv.get<AxiomAckState>(`axiom_acked:${stream}`);
        const through =
          stored === undefined ? request.through : Math.max(request.through, stored.through);
        this.#pruneExpiredReceipts(stream, through, request.now);
        const remaining = this.#recordPruneSuccess(stream, request.now);
        if (remaining < RECEIPT_PRUNE_ACK_INTERVAL) return;
      }
    } catch (error) {
      // The ack and receipt are already durable; a failed prune must never reject it.
      // The clock stays unadvanced so the next ack retries the pass.
      console.warn(
        JSON.stringify({
          event: 'audit_relay.receipt_prune_failed',
          stream,
          error: errorName(error),
        })
      );
    }
  }

  /**
   * Advances the prune clock only after the pass that scanned the receipts succeeded, keeping
   * any excess receipts that a single bounded scan could not account for so the next pass is
   * due. Re-reads the current rows because concurrent acks may have advanced the clock/count
   * while the caller awaited a verifier floor.
   */
  #recordPruneSuccess(stream: string, now: number): number {
    return this.ctx.storage.transactionSync(() => {
      const kv = this.ctx.storage.kv;
      const key = `axiom_acked:${stream}`;
      const throttleKey = pruneThrottleKey(stream);
      const current = kv.get<AxiomAckState>(key);
      if (current !== undefined) {
        const remaining = Math.max(0, (current.acksSincePrune ?? 0) - RECEIPT_PRUNE_SCAN_LIMIT);
        kv.put(key, {
          ...current,
          lastPruneAt: Math.max(current.lastPruneAt ?? 0, now),
          acksSincePrune: remaining,
        });
        if (kv.get<ReceiptPruneThrottle>(throttleKey) !== undefined) kv.delete(throttleKey);
        return remaining;
      }
      const throttle = kv.get<ReceiptPruneThrottle>(throttleKey);
      const remaining = Math.max(0, (throttle?.acksSincePrune ?? 0) - RECEIPT_PRUNE_SCAN_LIMIT);
      kv.put(throttleKey, {
        lastPruneAt: Math.max(throttle?.lastPruneAt ?? 0, now),
        acksSincePrune: remaining,
      });
      return remaining;
    });
  }

  /**
   * The atomic baseline seed: runs in one synchronous storage turn, after every remote
   * call for the stream has finished, so the row it merges is the freshest — a receipt
   * that landed mid-sweep is folded in, never overwritten. The 744 h warm-up starts
   * only when seeding actually skips an unproved range: when the already-folded acks
   * reach the archived head, the baseline is the legacy floor and the stream is clean
   * immediately. Already-seeded rows are repaired and persisted when they are trapped
   * below the override floor or carry foldable ahead ranges; otherwise they are returned
   * untouched.
   */
  #seedBaseline(stream: string, holes: { highSeq: number; legacyFloor: number }): AxiomAckState {
    return this.ctx.storage.transactionSync(() => {
      const kv = this.ctx.storage.kv;
      const key = `axiom_acked:${stream}`;
      const current = kv.get<AxiomAckState>(key);
      const floor = holes.legacyFloor;
      if (current !== undefined && current.baselineSeeded) {
        // A pre-fix seeded row can be trapped below the override floor: fold it up to
        // the floor (and any contiguous ahead ranges with it) and persist the repair.
        const folded = foldAck(Math.max(current.through, floor), current.ahead);
        if (folded.through === current.through && folded.ahead.length === current.ahead.length) {
          return current;
        }
        const reached = folded.through >= current.baselineSeq;
        const repaired: AxiomAckState = {
          through: folded.through,
          ahead: folded.ahead,
          baselineSeq: reached ? floor : current.baselineSeq,
          baselineAt: reached ? 0 : current.baselineAt,
          baselineSeeded: true,
          lastPruneAt: current.lastPruneAt,
          acksSincePrune: current.acksSincePrune,
        };
        kv.put(key, repaired);
        return repaired;
      }
      const separateThrottle =
        current === undefined ? kv.get<ReceiptPruneThrottle>(pruneThrottleKey(stream)) : undefined;
      const lastPruneAt =
        current !== undefined ? current.lastPruneAt : separateThrottle?.lastPruneAt;
      const acksSincePrune =
        current !== undefined ? current.acksSincePrune : separateThrottle?.acksSincePrune;
      const folded = foldAck(Math.max(current?.through ?? 0, floor), current?.ahead ?? []);
      const existingThrough = folded.through;
      if (existingThrough >= holes.highSeq) {
        const seeded: AxiomAckState = {
          through: existingThrough,
          ahead: folded.ahead,
          baselineSeq: floor,
          baselineAt: 0,
          baselineSeeded: true,
          lastPruneAt,
          acksSincePrune,
        };
        kv.put(key, seeded);
        if (separateThrottle !== undefined) kv.delete(pruneThrottleKey(stream));
        return seeded;
      }
      // An unproved range is actually skipped: record the baseline separately and keep
      // the REAL watermark where the receipts left it — jumping `through` to the
      // baseline would forge receipts for batches that were never acked.
      const baselineSeq = holes.highSeq;
      const seeded: AxiomAckState = {
        through: existingThrough,
        ahead: folded.ahead,
        baselineSeq,
        baselineAt: baselineSeq > floor ? Date.now() : 0,
        baselineSeeded: true,
        lastPruneAt,
        acksSincePrune,
      };
      kv.put(key, seeded);
      if (separateThrottle !== undefined) kv.delete(pruneThrottleKey(stream));
      return seeded;
    });
  }

  /**
   * Persists a custody sweep's folded effective watermark: once the baseline is trusted
   * (warm-up expired or real receipts reached it), the folded `through` and the shrunken
   * `ahead` are written back in one synchronous turn that re-folds the freshest row, so
   * `ahead` never stays non-empty (or grows toward its 64-entry cap) forever.
   */
  #persistFolded(stream: string, baselineSeq: number, floor: number): void {
    this.ctx.storage.transactionSync(() => {
      const kv = this.ctx.storage.kv;
      const key = `axiom_acked:${stream}`;
      const current = kv.get<AxiomAckState>(key);
      if (current === undefined) return;
      const folded = foldAck(Math.max(current.through, baselineSeq), current.ahead);
      if (folded.through === current.through && folded.ahead.length === current.ahead.length) {
        return;
      }
      const reached = current.baselineSeeded && folded.through >= current.baselineSeq;
      kv.put(key, {
        through: folded.through,
        ahead: folded.ahead,
        baselineSeq: reached ? floor : current.baselineSeq,
        baselineAt: reached ? 0 : current.baselineAt,
        baselineSeeded: current.baselineSeeded,
        lastPruneAt: current.lastPruneAt,
        acksSincePrune: current.acksSincePrune,
      });
    });
  }

  /**
   * Authoritative retained-custody totals over every `sts:*:bundle:*` stream, for the
   * hourly sweep log the STS delete gate verifies: parked manual-resend records, rows
   * whose Axiom copy is still owed, and unresolved sequence holes — each stream freshly
   * hole-checked first. Streams are enumerated from the archive's own prefixes plus this
   * registry's legacy `head:` inventory and durable `custody_stream:` and `axiom_acked:`
   * inventories (custody-only actors an archive listing can miss). Any enumeration or
   * per-stream failure throws, so the caller logs no counts at all.
   */
  async stsBundleCustody(): Promise<{
    hotCopyParked: number;
    deadLetterAxiomOwed: number;
    directAxiomPending: number;
    incompleteScans: number;
    sequenceHoles: number;
    streamsChecked: number;
  }> {
    const streams = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const listed = await this.env.AUDIT_ARCHIVE.list({
        prefix: `${ARCHIVE_PREFIX}sts:`,
        delimiter: '/',
        limit: 1000,
        cursor,
      });
      for (const prefix of listed.delimitedPrefixes) {
        const stream = prefix.slice(ARCHIVE_PREFIX.length, -1);
        if (/^sts:[^:]+:bundle:/.test(stream)) streams.add(stream);
      }
      cursor = listed.truncated ? listed.cursor : undefined;
      if (cursor === undefined) break;
      if (page === 49) throw new Error('sts bundle stream enumeration truncated');
    }
    const listed = await this.#listCustodyKeys('head:');
    for (const key of listed) {
      const stream = key.slice('head:'.length);
      if (/^sts:[^:]+:bundle:/.test(stream)) streams.add(stream);
    }
    // Durable inventories of streams that may hold only DO custody: registered on first
    // batch/row sight, and every stream with an Axiom ack row. A stream found only here is
    // still hole-checked and counted, never presumed clean.
    const custodyStreams = await this.#listCustodyKeys('custody_stream:');
    for (const key of custodyStreams) {
      const stream = key.slice('custody_stream:'.length);
      if (/^sts:[^:]+:bundle:/.test(stream)) streams.add(stream);
    }
    const acked = await this.#listCustodyKeys('axiom_acked:');
    for (const key of acked) {
      const stream = key.slice('axiom_acked:'.length);
      if (/^sts:[^:]+:bundle:/.test(stream)) streams.add(stream);
    }
    let hotCopyParked = 0;
    let deadLetterAxiomOwed = 0;
    let directAxiomPending = 0;
    let incompleteScans = 0;
    let sequenceHoles = 0;
    const ordered = [...streams];
    for (let at = 0; at < ordered.length; at += 8) {
      const wave = ordered.slice(at, at + 8);
      const results = await Promise.all(
        wave.map(async stream => {
          const verifier = getVerifierDOStub(this.env, stream);
          const [counts, holes] = await Promise.all([
            auditStreamNs(this.env).getByName(stream).custodyCounts(),
            verifier.check(stream),
          ]);
          return { stream, counts, holes };
        })
      );
      for (const { stream, counts, holes } of results) {
        hotCopyParked += counts.hotCopyParked;
        deadLetterAxiomOwed += counts.axiomOwed;
        sequenceHoles += holes.unresolvedHoles;
        if (!holes.complete) incompleteScans += 1;
        // A direct batch sits in R2 awaiting Axiom while the acked watermark trails the
        // archived head. No ack record at all counts only once the head has moved past
        // the legacy floor (direct-era batches exist); at or below it, legacy custody
        // counts above are the whole story.
        // First sight of a pre-existing stream: seed its one-time rollout baseline at
        // the verifier's archived head — in one atomic storage turn that re-reads the
        // freshest ack row (receipts may have landed while the verifier RPCs above were
        // in flight) and merges them, discarding none. The real watermark never jumps
        // to the baseline; receipts advance it contiguously from where they left it.
        // Seeding waits for a complete scan: a truncated first sweep must not persist
        // a baseline at a head the archive has not yet proven.
        const ackState = holes.complete
          ? this.#seedBaseline(stream, holes)
          : ((await this.ctx.storage.get<AxiomAckState>(`axiom_acked:${stream}`)) ?? {
              through: holes.legacyFloor,
              ahead: [],
              baselineSeq: holes.legacyFloor,
              baselineAt: 0,
              baselineSeeded: false,
            });
        const baselineSeq = ackState.baselineSeeded ? ackState.baselineSeq : holes.legacyFloor;
        const baselineAt = ackState.baselineSeeded ? ackState.baselineAt : 0;
        // The baseline counts as covered only once it has aged out of the 744 h proof
        // window; until then only real receipts (which clear it on reaching it) count.
        const baselineWarming =
          baselineSeq > holes.legacyFloor &&
          ackState.through < baselineSeq &&
          Date.now() - baselineAt < ROLLOUT_BASELINE_WARMUP_MS;
        const effective = baselineWarming
          ? { through: ackState.through, ahead: ackState.ahead }
          : foldAck(Math.max(ackState.through, baselineSeq), ackState.ahead);
        // A trusted baseline's fold is persisted, so a folded `ahead` range leaves
        // storage instead of being re-folded (and counted against the cap) every sweep.
        if (!baselineWarming && ackState.baselineSeeded) {
          this.#persistFolded(stream, baselineSeq, holes.legacyFloor);
        }
        if (effective.through < holes.highSeq || effective.ahead.length > 0 || baselineWarming) {
          directAxiomPending += 1;
        }
      }
    }
    return {
      hotCopyParked,
      deadLetterAxiomOwed,
      directAxiomPending,
      incompleteScans,
      sequenceHoles,
      streamsChecked: ordered.length,
    };
  }

  /**
   * The exporter's checkpoint. A missing or malformed value restarts the
   * bounded catch-up from the previous hour/day; it never restarts from zero,
   * so an object is written at most once per window.
   */
  async readInfisicalAuditCursor(): Promise<InfisicalAuditCursor> {
    const stored = await this.ctx.storage.get<unknown>(INFISICAL_AUDIT_CURSOR);
    if (stored === null || typeof stored !== 'object') {
      return {
        hourlyThrough: null,
        hourlyScannedThrough: null,
        hourlyAnchor: null,
        dailyThrough: null,
        dailyScannedThrough: null,
        dailyAnchor: null,
        axiomDigests: {},
        dailyProgress: null,
        hourlyDeferredAttempts: 0,
        pendingHourly: null,
        hourlyGaps: [],
        dailyGaps: [],
        dailyGappedHours: [],
        hourlyProgress: null,
        hourlySliceGaps: [],
        dailyDeferredAttempts: 0,
      };
    }
    const readHours = (hours: unknown): Record<string, DailyPartEntry> => {
      const result: Record<string, DailyPartEntry> = {};
      if (hours === null || typeof hours !== 'object') return result;
      for (const [hh, entry] of Object.entries(hours)) {
        if (entry === null || typeof entry !== 'object') continue;
        const { key, digest, events, posted } = entry as {
          key?: unknown;
          digest?: unknown;
          events?: unknown;
          posted?: unknown;
        };
        if (
          typeof key === 'string' &&
          typeof digest === 'string' &&
          typeof events === 'number' &&
          Number.isInteger(events) &&
          typeof posted === 'boolean'
        ) {
          result[hh] = { key, digest, events, posted };
        }
      }
      return result;
    };
    const readGapStrings = (candidate: unknown, field: 'hourStart' | 'day'): string[] => {
      if (!Array.isArray(candidate)) return [];
      const result: string[] = [];
      for (const item of candidate) {
        if (typeof item === 'string') {
          result.push(field === 'day' ? item.slice(0, 10) : item);
          continue;
        }
        if (item === null || typeof item !== 'object') continue;
        const value = (item as { hourStart?: unknown; day?: unknown })[field];
        if (typeof value === 'string') result.push(field === 'day' ? value.slice(0, 10) : value);
      }
      return result;
    };
    const readProgress = (candidate: unknown): DailyProgress | null => {
      if (candidate === null || typeof candidate !== 'object') return null;
      const fields = candidate as {
        day?: unknown;
        hours?: unknown;
        gaps?: unknown;
        hourSlices?: unknown;
      };
      if (typeof fields.day !== 'string') return null;
      const hourSlices: Record<string, HourlyProgress> = {};
      if (fields.hourSlices !== null && typeof fields.hourSlices === 'object') {
        for (const [label, entry] of Object.entries(fields.hourSlices)) {
          const parsed = readHourlyProgress(entry);
          if (parsed !== null) hourSlices[label] = parsed;
        }
      }
      return {
        day: fields.day,
        hours: readHours(fields.hours),
        gaps: readGapStrings(fields.gaps, 'hourStart'),
        hourSlices,
      };
    };
    const readSlices = (slices: unknown): Record<string, HourlySliceEntry> => {
      const result: Record<string, HourlySliceEntry> = {};
      if (slices === null || typeof slices !== 'object') return result;
      for (const [label, entry] of Object.entries(slices)) {
        if (entry === null || typeof entry !== 'object') continue;
        const { key, digest, events, posted } = entry as {
          key?: unknown;
          digest?: unknown;
          events?: unknown;
          posted?: unknown;
        };
        if (
          typeof key === 'string' &&
          typeof digest === 'string' &&
          typeof events === 'number' &&
          Number.isInteger(events)
        ) {
          result[label] = { key, digest, events, posted: posted === true };
        }
      }
      return result;
    };
    const readHourlyProgress = (candidate: unknown): HourlyProgress | null => {
      if (candidate === null || typeof candidate !== 'object') return null;
      const fields = candidate as { hourStart?: unknown; slices?: unknown; gaps?: unknown };
      if (typeof fields.hourStart !== 'string') return null;
      return {
        hourStart: fields.hourStart,
        slices: readSlices(fields.slices),
        gaps: readGapStrings(fields.gaps, 'hourStart'),
      };
    };
    const value = stored as {
      hourlyThrough?: unknown;
      hourlyScannedThrough?: unknown;
      hourlyAnchor?: unknown;
      dailyThrough?: unknown;
      dailyScannedThrough?: unknown;
      dailyAnchor?: unknown;
      axiomDigests?: unknown;
      dailyProgress?: unknown;
      hourlyDeferredAttempts?: unknown;
      pendingHourly?: unknown;
      hourlyGaps?: unknown;
      dailyGaps?: unknown;
      dailyGappedHours?: unknown;
      hourlyProgress?: unknown;
      hourlySliceGaps?: unknown;
      dailyDeferredAttempts?: unknown;
    };
    const iso = (candidate: unknown): string | null =>
      typeof candidate === 'string' ? candidate : null;
    const digests: Record<string, string> = {};
    if (value.axiomDigests !== null && typeof value.axiomDigests === 'object') {
      for (const [key, digest] of Object.entries(value.axiomDigests)) {
        if (typeof digest === 'string') digests[key] = digest;
      }
    }
    const dailyProgress = readProgress(value.dailyProgress);
    const pending = value.pendingHourly;
    const pendingHourly =
      pending !== null &&
      typeof pending === 'object' &&
      typeof (pending as { hourStart?: unknown }).hourStart === 'string' &&
      typeof (pending as { key?: unknown }).key === 'string' &&
      typeof (pending as { digest?: unknown }).digest === 'string'
        ? {
            hourStart: (pending as { hourStart: string }).hourStart,
            key: (pending as { key: string }).key,
            digest: (pending as { digest: string }).digest,
          }
        : null;
    const hourlyThrough = iso(value.hourlyThrough);
    const dailyThrough = iso(value.dailyThrough);
    return {
      hourlyThrough,
      // An older checkpoint predates the scan cursor: it mirrors the delivered one.
      hourlyScannedThrough: iso(value.hourlyScannedThrough) ?? hourlyThrough,
      hourlyAnchor: iso(value.hourlyAnchor),
      dailyThrough,
      dailyScannedThrough: iso(value.dailyScannedThrough) ?? dailyThrough,
      dailyAnchor: iso(value.dailyAnchor),
      axiomDigests: digests,
      dailyProgress,
      hourlyDeferredAttempts:
        typeof value.hourlyDeferredAttempts === 'number' &&
        Number.isInteger(value.hourlyDeferredAttempts) &&
        value.hourlyDeferredAttempts >= 0
          ? value.hourlyDeferredAttempts
          : 0,
      dailyDeferredAttempts:
        typeof value.dailyDeferredAttempts === 'number' &&
        Number.isInteger(value.dailyDeferredAttempts) &&
        value.dailyDeferredAttempts >= 0
          ? value.dailyDeferredAttempts
          : 0,
      pendingHourly,
      hourlyGaps: readGapStrings(value.hourlyGaps, 'hourStart'),
      dailyGaps: readGapStrings(value.dailyGaps, 'day'),
      dailyGappedHours: readGapStrings(value.dailyGappedHours, 'hourStart'),
      hourlyProgress: readHourlyProgress(value.hourlyProgress),
      hourlySliceGaps: readGapStrings(value.hourlySliceGaps, 'hourStart'),
    };
  }

  async writeInfisicalAuditCursor(cursor: InfisicalAuditCursor): Promise<void> {
    await this.ctx.storage.put(INFISICAL_AUDIT_CURSOR, cursor);
  }
}

export function getRegistryDOStub(
  env: Pick<Env, 'AUDIT_REGISTRY' | 'AUDIT_DO_JURISDICTION'>
): DurableObjectStub<RegistryDO> {
  return auditRegistryNs(env).getByName('registry');
}
