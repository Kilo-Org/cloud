import { DurableObject } from 'cloudflare:workers';
import { AUDIT_BATCH_MAX_COMPRESSED_BYTES, decodeAuditBatch } from '@kilocode/sts-contracts';
import type { AuditBatch } from '@kilocode/sts-contracts';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import type { Env } from '../env';
import { archiveObjectKey, readArchivedObjectBounded, type ArchivedRead } from '../relay/archive';
import { canonicalJson } from '../relay/canonical';
import { deliverAxiom, deliverBatch } from '../relay/direct-archive';
import { errorName } from '../relay/error-name';
import * as backup from './stream/dead-letter-backup';

/** Legacy custody rows one alarm delivers before it re-arms at once. */
export const LEGACY_DRAIN_ROWS_PER_ALARM = 10;
/** One alarm stops starting legacy rows after about this long and re-arms at once. */
export const LEGACY_DRAIN_BUDGET_MS = 5_000;
/** The safety-net wake kept while any legacy row remains, so a kill mid-run cannot strand it. */
export const LEGACY_DRAIN_WATCHDOG_MS = 5 * 60 * 1000;
/** A failed legacy delivery is retried from the alarm this long after the failed run. */
export const LEGACY_DRAIN_RETRY_MS = 60 * 1000;

const HOT_STATE_KEY = 'hot_state';
const UNREADABLE_KEY = 'unreadable';
const HOT_COPY_PREFIX = 'hot_copy:';
const PENDING_STATE_KEY = 'pending_state';
const PENDING_CURSOR_KEY = 'pending_cursor';
const PENDING_COUNTERS_KEY = 'pending_counters';
const PENDING_PREFIX = 'pending:';

/**
 * One batch a previous build held because it arrived ahead of a missing range, keyed
 * `pending:<fromSeq, 12 digits>`: its exact envelope, range, content digest and admission time.
 */
type PendingRow = {
  fromSeq: number;
  toSeq: number;
  stream: string;
  digest: string;
  envelope: Uint8Array;
  admittedAt: number;
};

/** Rows and envelope bytes in the legacy pending store, as the previous build accounted them. */
type PendingCounters = { rows: number; bytes: number };

/** Why a previous build could mark one hot-copy row, or `pending` before its first ingest. */
export type HotCopyFailureReason =
  | 'axiom_rejected'
  | 'axiom_refused'
  | 'axiom_unavailable'
  | 'secrets_denied'
  | 'secrets_unavailable'
  | 'archive_unreadable'
  | 'archive_unavailable';

/** One archived range whose Axiom delivery a previous build still owed, keyed by its `toSeq`. */
export type HotStoreGap = {
  stream: string;
  fromSeq: number;
  toSeq: number;
  reason: 'pending' | HotCopyFailureReason;
  recordedAt: string;
};

/**
 * The fate `acceptBatch` reports to a previous-build caller: exactly the `accepted` and `retry`
 * shapes that build was written against, now meaning direct delivery to both sinks succeeded or
 * failed.
 */
export type StreamOutcome =
  | {
      kind: 'accepted';
      stream: string;
      fromSeq: number;
      toSeq: number;
      hash: string;
      archive: 'written' | 'existing';
      hotCopy: 'delivered' | 'owed';
    }
  | {
      kind: 'retry';
      stream: string;
      fromSeq: number;
      reason: 'gap' | 'archive';
      delaySeconds: number;
      headAdvancedAt: number | null;
    };

type DrainLane = { remaining: boolean; failed: boolean };

/**
 * The one-way drain of the state the previous relay build left in this object. New queue and DLQ
 * deliveries no longer come here: they write directly to R2 and Axiom and ack only after both.
 * What remains is three kinds of legacy custody, each finished on its own original terms and then
 * deleted from this object's storage (never from R2):
 *
 * - `pending:` rows, batches held whole because they arrived out of order. Each is validated
 *   (envelope, stream and range identity, canonical content hash) and delivered to both sinks
 *   with `deliverBatch`, in storage order and regardless of sequence order: the missing range a
 *   row once waited for no longer matters. The row is deleted only after both sinks confirm.
 * - `hot_copy:` rows, ranges already in the legacy chain archive whose Axiom copy was still
 *   owed. Each is delivered from its original chain archive object, which is read but never
 *   rewritten or deleted. `hot_copy_parked:` rows are a manual-resend record of the previous
 *   build: they are left exactly as stored and never resent here.
 * - dead-letter backup rows already held, drained to their existing immutable keys by
 *   `stream/dead-letter-backup`. No new backup is admitted.
 *
 * Failures are logged and retried from the alarm; nothing here pages, orders, or stores a new
 * batch. The class keeps its name so every existing actor, including streams no registry lists,
 * is this code after deploy and drains itself from its stored alarm, its constructor watchdog,
 * or `resumeLegacyDrain`.
 */
export class StreamDO extends DurableObject<Env> {
  // Serialises alarm runs and stray previous-build calls inside the instance: R2 and fetch
  // awaits open the input gate, so without it two runs could deliver and delete the same row.
  private tail: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Any legacy row must keep a wake across eviction: the alarm that would serve it may have
    // been consumed by an unrelated run before this instance was evicted. One bounded listing
    // per lane on cold initialisation only, never trusting a counter a crash could strand.
    void ctx.blockConcurrencyWhile(async () => {
      if ((await this.hasLegacyWork()) && (await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(Date.now());
      }
    });
  }

  /**
   * Previous-build queue workers still in flight during the deploy call this RPC and must get a
   * proper `accepted` outcome. It performs the same direct delivery as the new queue path (both
   * sinks, no ordering, nothing stored here); `hash` is the batch's canonical content digest.
   * A failed delivery answers `retry`, so that worker retries the message as it always did.
   */
  acceptBatch(batch: AuditBatch, _custody = false): Promise<StreamOutcome> {
    return this.serialised(async () => {
      try {
        const { archive } = await deliverBatch(this.env, batch);
        return {
          kind: 'accepted',
          stream: batch.stream,
          fromSeq: batch.fromSeq,
          toSeq: batch.toSeq,
          hash: await sha256Hex(canonicalJson(batch)),
          archive,
          hotCopy: 'delivered',
        } satisfies StreamOutcome;
      } catch (error) {
        console.error(
          JSON.stringify({
            event: 'audit_relay.legacy_accept_failed',
            stream: batch.stream,
            fromSeq: batch.fromSeq,
            toSeq: batch.toSeq,
            error: errorName(error),
          })
        );
        return {
          kind: 'retry',
          stream: batch.stream,
          fromSeq: batch.fromSeq,
          reason: 'archive',
          delaySeconds: LEGACY_DRAIN_RETRY_MS / 1000,
          headAdvancedAt: null,
        } satisfies StreamOutcome;
      }
    });
  }

  /**
   * Re-arms this actor's drain for the hourly coordinator: an actor whose alarm was lost (or
   * that no listing discovered at deploy) gets a wake now when it still holds legacy work, and
   * the call is a no-op for a drained actor.
   */
  resumeLegacyDrain(): Promise<void> {
    return this.serialised(async () => {
      if (await this.hasLegacyWork()) await this.ctx.storage.setAlarm(Date.now());
    });
  }

  async alarm(): Promise<void> {
    await this.serialised(async () => {
      // Before any I/O, keep a watchdog wake while rows remain: the alarm that woke this run is
      // already consumed, and a kill mid-run must not strand custody.
      if (await this.hasLegacyWork()) {
        await this.armAt(Date.now() + LEGACY_DRAIN_WATCHDOG_MS);
      }

      try {
        const deadline = Date.now() + LEGACY_DRAIN_BUDGET_MS;
        const pending = await this.drainPending(deadline);
        const hot = await this.drainHotCopy(deadline);
        const lanes = [pending, hot];
        const dues: number[] = [];
        if (lanes.some(lane => lane.remaining && !lane.failed)) dues.push(Date.now());
        if (lanes.some(lane => lane.failed)) dues.push(Date.now() + LEGACY_DRAIN_RETRY_MS);
        if (lanes.some(lane => lane.remaining)) dues.push(Date.now() + LEGACY_DRAIN_WATCHDOG_MS);
        if (dues.length > 0) await this.armAt(Math.min(...dues));
      } finally {
        // The backup lane is retention only and runs even when a drain lane threw, so a stuck
        // stream never holds a dead letter's bytes back from R2.
        const retained = await this.ctx.storage.get<backup.BackupCounters>(
          backup.DEAD_LETTER_BACKUP_COUNTERS_KEY
        );
        const due = await backup.drain(this.backupContext(), retained);
        if (due !== null) await this.armAt(due);
      }
    });
  }

  private backupContext(): backup.BackupContext {
    return {
      storage: this.ctx.storage,
      bucket: this.env.AUDIT_ARCHIVE,
      ownsStream: name => this.ownsStream(name),
      backoffMs,
    };
  }

  private serialised<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work);
    this.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Delivers every held `pending:` row it can within the slice, oldest listing first and with
   * no sequence condition: a row the previous build held behind a gap migrates now. A row is
   * deleted only after `deliverBatch` proves both sinks; any failure or invalid row stays
   * exactly as stored for the retry wake and blocks no later row.
   */
  private async drainPending(deadline: number): Promise<DrainLane> {
    const listed = await this.ctx.storage.list<PendingRow>({
      prefix: PENDING_PREFIX,
      limit: LEGACY_DRAIN_ROWS_PER_ALARM + 1,
    });
    const entries = [...listed.entries()];
    if (entries.length === 0) {
      await this.clearPendingBookkeeping();
      return { remaining: false, failed: false };
    }
    let remaining = entries.length > LEGACY_DRAIN_ROWS_PER_ALARM;
    let failed = false;
    let processed = 0;

    for (const [key, row] of entries.slice(0, LEGACY_DRAIN_ROWS_PER_ALARM)) {
      if (processed > 0 && Date.now() >= deadline) {
        remaining = true;
        break;
      }
      processed += 1;
      const batch = await this.validPendingBatch(key, row);
      if (batch === null) {
        failed = true;
        remaining = true;
        continue;
      }
      try {
        const { archive } = await deliverBatch(this.env, batch, row.envelope);
        await this.removePendingRow(key, row);
        console.log(
          JSON.stringify({
            event: 'audit_relay.legacy_pending_delivered',
            stream: row.stream,
            fromSeq: row.fromSeq,
            toSeq: row.toSeq,
            archive,
          })
        );
      } catch (error) {
        failed = true;
        remaining = true;
        console.error(
          JSON.stringify({
            event: 'audit_relay.legacy_pending_failed',
            stream: row.stream,
            fromSeq: row.fromSeq,
            toSeq: row.toSeq,
            error: errorName(error),
          })
        );
      }
    }

    if (!remaining) {
      const [next] = [
        ...(await this.ctx.storage.list({ prefix: PENDING_PREFIX, limit: 1 })).keys(),
      ];
      remaining = next !== undefined;
    }
    if (!remaining) await this.clearPendingBookkeeping();
    return { remaining, failed };
  }

  /**
   * The batch a held row may deliver, or null when the row is not intact: its key must be its own
   * `fromSeq` key in this (the owning) object, the envelope must decode to the row's stream and
   * range, and that batch's canonical hash must equal the digest stored with the row. An invalid
   * row is logged and kept byte for byte, never delivered and never dropped.
   */
  private async validPendingBatch(key: string, row: PendingRow): Promise<AuditBatch | null> {
    const invalid = (reason: string): null => {
      console.error(
        JSON.stringify({
          event: 'audit_relay.legacy_pending_invalid',
          stream: row.stream,
          fromSeq: row.fromSeq,
          toSeq: row.toSeq,
          reason,
        })
      );
      return null;
    };
    if (
      !(row.envelope instanceof Uint8Array) ||
      row.envelope.byteLength > AUDIT_BATCH_MAX_COMPRESSED_BYTES ||
      key !== pendingKey(row.fromSeq) ||
      !Number.isSafeInteger(row.fromSeq) ||
      !Number.isSafeInteger(row.toSeq)
    ) {
      return invalid('payload');
    }
    let batch: AuditBatch;
    try {
      batch = await decodeAuditBatch(row.envelope);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'audit_relay.legacy_pending_invalid',
          stream: row.stream,
          fromSeq: row.fromSeq,
          toSeq: row.toSeq,
          reason: 'undecodable',
          error: errorName(error),
        })
      );
      return null;
    }
    if (batch.stream !== row.stream || batch.fromSeq !== row.fromSeq || batch.toSeq !== row.toSeq) {
      return invalid('identity');
    }
    if (!this.ownsStream(row.stream)) return invalid('identity');
    if ((await sha256Hex(canonicalJson(batch))) !== row.digest) return invalid('digest');
    return batch;
  }

  /**
   * Removes one delivered row and its accounting in one atomic write. Only the row's own key is
   * deleted: R2 objects are evidence and are never deleted by this drain.
   */
  private async removePendingRow(key: string, row: PendingRow): Promise<void> {
    const counters = (await this.ctx.storage.get<PendingCounters>(PENDING_COUNTERS_KEY)) ?? {
      rows: 0,
      bytes: 0,
    };
    await Promise.all([
      this.ctx.storage.delete(key),
      this.ctx.storage.put<PendingCounters>(PENDING_COUNTERS_KEY, {
        rows: Math.max(0, counters.rows - 1),
        bytes: Math.max(0, counters.bytes - row.envelope.byteLength),
      }),
    ]);
  }

  /** Deletes the previous build's pending bookkeeping once no held row remains. */
  private async clearPendingBookkeeping(): Promise<void> {
    await Promise.all([
      this.ctx.storage.delete(PENDING_COUNTERS_KEY),
      this.ctx.storage.delete(PENDING_STATE_KEY),
      this.ctx.storage.delete(PENDING_CURSOR_KEY),
    ]);
  }

  /**
   * Delivers every owed `hot_copy:` row it can within the slice, from the row's original legacy
   * chain archive object. The archive object is only read; its bytes stay as the previous build
   * wrote them. A row is deleted only after Axiom proves the ingest, and a
   * missing, corrupt or mismatched archive object keeps the row for the retry wake (logged,
   * never parked here). `hot_copy_parked:` rows are not listed and never resent.
   */
  private async drainHotCopy(deadline: number): Promise<DrainLane> {
    const listed = await this.ctx.storage.list<HotStoreGap>({
      prefix: HOT_COPY_PREFIX,
      limit: LEGACY_DRAIN_ROWS_PER_ALARM + 1,
    });
    const entries = [...listed.entries()];
    if (entries.length === 0) {
      await Promise.all([
        this.ctx.storage.delete(HOT_STATE_KEY),
        this.ctx.storage.delete(UNREADABLE_KEY),
      ]);
      return { remaining: false, failed: false };
    }
    let remaining = entries.length > LEGACY_DRAIN_ROWS_PER_ALARM;
    let failed = false;
    let processed = 0;

    for (const [key, row] of entries.slice(0, LEGACY_DRAIN_ROWS_PER_ALARM)) {
      if (processed > 0 && Date.now() >= deadline) {
        remaining = true;
        break;
      }
      processed += 1;
      const batch = await this.legacyHotBatch(key, row);
      if (batch === null) {
        failed = true;
        remaining = true;
        continue;
      }
      try {
        // Axiom only: the range is already archived in its legacy chain object, and no new R2
        // object is written for it.
        await deliverAxiom(this.env, batch.events);
        await this.ctx.storage.delete(key);
        console.log(
          JSON.stringify({
            event: 'audit_relay.legacy_hot_copy_delivered',
            stream: row.stream,
            fromSeq: row.fromSeq,
            toSeq: row.toSeq,
          })
        );
      } catch (error) {
        failed = true;
        remaining = true;
        console.error(
          JSON.stringify({
            event: 'audit_relay.legacy_hot_copy_failed',
            stream: row.stream,
            fromSeq: row.fromSeq,
            toSeq: row.toSeq,
            error: errorName(error),
          })
        );
      }
    }

    if (!remaining) {
      const [next] = [
        ...(await this.ctx.storage.list({ prefix: HOT_COPY_PREFIX, limit: 1 })).keys(),
      ];
      remaining = next !== undefined;
    }
    if (!remaining) {
      await Promise.all([
        this.ctx.storage.delete(HOT_STATE_KEY),
        this.ctx.storage.delete(UNREADABLE_KEY),
      ]);
    }
    return { remaining, failed };
  }

  /**
   * The archived batch one owed row may deliver, or null: the row must be stored under its own
   * `toSeq` key in this (the owning) object, and the bounded read of its legacy chain archive
   * object must decode to the row's exact stream and range. A read failure is logged and the
   * row stays for the retry wake.
   */
  private async legacyHotBatch(key: string, row: HotStoreGap): Promise<AuditBatch | null> {
    const invalid = (reason: string): null => {
      console.error(
        JSON.stringify({
          event: 'audit_relay.legacy_hot_copy_invalid',
          stream: row.stream,
          fromSeq: row.fromSeq,
          toSeq: row.toSeq,
          reason,
        })
      );
      return null;
    };
    if (
      key !== hotCopyKey(row.toSeq) ||
      !Number.isSafeInteger(row.fromSeq) ||
      !Number.isSafeInteger(row.toSeq) ||
      !this.ownsStream(row.stream)
    ) {
      return invalid('identity');
    }
    let read: ArchivedRead;
    try {
      read = await readArchivedObjectBounded(
        this.env.AUDIT_ARCHIVE,
        archiveObjectKey(row.stream, row.toSeq)
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'audit_relay.legacy_hot_copy_invalid',
          stream: row.stream,
          fromSeq: row.fromSeq,
          toSeq: row.toSeq,
          reason: 'archive_unavailable',
          error: errorName(error),
        })
      );
      return null;
    }
    if (read.kind !== 'ok') return invalid(read.kind);
    const { batch } = read.object;
    if (batch.stream !== row.stream || batch.fromSeq !== row.fromSeq || batch.toSeq !== row.toSeq) {
      return invalid('identity');
    }
    return batch;
  }

  /** True while this actor holds any legacy row the alarm still owes work to. */
  private async hasLegacyWork(): Promise<boolean> {
    const [pending, hot, retained] = await Promise.all([
      this.ctx.storage.list({ prefix: PENDING_PREFIX, limit: 1 }),
      this.ctx.storage.list({ prefix: HOT_COPY_PREFIX, limit: 1 }),
      this.ctx.storage.get<backup.BackupCounters>(backup.DEAD_LETTER_BACKUP_COUNTERS_KEY),
    ]);
    return pending.size > 0 || hot.size > 0 || backup.needsWake(retained);
  }

  /** This object is the namespace's stable id for `stream`; no network. */
  private ownsStream(stream: string): boolean {
    return this.ctx.id.equals(this.env.AUDIT_STREAM.idFromName(stream));
  }

  /** Moves the one alarm earlier when `due` is sooner; never delays an earlier wake. */
  private async armAt(due: number): Promise<void> {
    if (!Number.isFinite(due)) return;
    const scheduled = await this.ctx.storage.getAlarm();
    if (scheduled === null || scheduled > due) await this.ctx.storage.setAlarm(due);
  }
}

/** One held row's key: zero-padded so a listing is sequence order, as the previous build wrote it. */
function pendingKey(fromSeq: number): string {
  return `${PENDING_PREFIX}${String(fromSeq).padStart(12, '0')}`;
}

/** One owed hot-copy row's key, keyed by its `toSeq` as the previous build wrote it. */
function hotCopyKey(toSeq: number): string {
  return `${HOT_COPY_PREFIX}${String(toSeq).padStart(12, '0')}`;
}

/** 30 s, 60 s, 120 s … capped at 15 minutes, each scaled by a jitter in [0.5, 1). */
export function backoffMs(attempts: number): number {
  const capped = Math.min(30_000 * 2 ** Math.max(attempts - 1, 0), 15 * 60 * 1000);
  return Math.floor(capped * (0.5 + Math.random() / 2));
}

export function getStreamDOStub(
  env: Pick<Env, 'AUDIT_STREAM'>,
  stream: string
): DurableObjectStub<StreamDO> {
  return env.AUDIT_STREAM.get(env.AUDIT_STREAM.idFromName(stream));
}
