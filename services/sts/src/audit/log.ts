import {
  AuditEventSchema,
  assertRelayableSerialized,
  encodePrevalidatedAuditBatchJson,
  relayAudit,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import {
  advanceAuditWatermark,
  insertAuditEvent,
  isStalePastAlarm,
  pruneAuditEventsIfDue,
  readAuditPruneAt,
  readAuditWatermark,
  readOldestAuditEvent,
  recordAuditPrune,
  replaceAlarmAt,
  scheduleAlarmAt as armAlarmAt,
  selectAuditEventRelayRows,
  selectLatestAuditSeq,
  shouldReplaceAlarm,
  STALE_ALARM_GRACE_MS,
} from '@kilocode/worker-utils';
import { and, asc, between, count, desc, eq, gt, lte, or, sql } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import {
  AUDIT_RETENTION_MS,
  PRUNE_INTERVAL_MS,
  RELAY_DELAY_MS,
  RELAY_RETRY_MS,
} from '../constants';
import { auditEvent } from '../db/audit-tables';
import { bundleDeliveredKey } from '../db/bundle-schema';
import { isNonOwnSecretSource, parseSharedRefSource } from '../types';
import {
  BUNDLE_DELIVERED_EVENT_TYPE,
  bundleDeliveredSecretAttributesOf,
  isValidatedAuditEvent,
  type BundleDeliveredSecretAttributes,
} from './events';

/** KV key: every audit row at or below this sequence is indexed in `bundle_delivered_key`. */
export const BUNDLE_DELIVERED_KEY_CHECKPOINT = 'bundle-delivered-key-index-v1-through-seq';
/**
 * KV key: contiguous sequence range `[start, end]` atomically indexed by live
 * `appendBundleDelivery` calls while an unindexed legacy gap sits below `start`.
 * Covers valid zero-key deliveries as well as multi-key ones, and lets backfill
 * scan only the fixed gap `(checkpoint, start)` instead of re-reading live traffic.
 */
export const BUNDLE_DELIVERED_KEY_LIVE_SUFFIX = 'bundle-delivered-key-index-v1-live-suffix';
type LiveIndexedSuffix = { start: number; end: number };

function readLiveIndexedSuffix(kv: DurableObjectStorage['kv']): LiveIndexedSuffix | undefined {
  const raw = kv.get<unknown>(BUNDLE_DELIVERED_KEY_LIVE_SUFFIX);
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { start, end } = raw as Record<string, unknown>;
  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 1 ||
    end < start
  ) {
    return undefined;
  }
  return { start, end };
}

/** One secret key a `bundle.delivered` event names, and whether it proved own-folder provenance. */
export type BundleDeliveredKeyProjection = { key: string; ownFolder: 0 | 1 };

/**
 * The `json_each` values `insertDeliveredKeys` binds for `rows`, as one JSON string: a
 * prototype-safe object mapping each (already deduplicated) key to its `0 | 1`
 * own-folder flag, so SQLite exposes the pair as the scalar `key`/`atom` columns.
 */
export function bundleDeliveredKeyValuesJson(
  rows: readonly BundleDeliveredKeyProjection[]
): string {
  const values = Object.create(null) as Record<string, 0 | 1>;
  for (const row of rows) values[row.key] = row.ownFolder;
  return JSON.stringify(values);
}

/**
 * Merges delivered keys: `shared`/`group` keys and `ref:/shared/<key>` targets are non-own,
 * duplicates OR with own-folder winning, and empty keys throw.
 */
function mergeBundleDeliveredKeys(
  entries: readonly { key?: string; source?: string }[]
): Array<BundleDeliveredKeyProjection> {
  const merged = new Map<string, 0 | 1>();
  const add = (key: string, ownFolder: 0 | 1): void => {
    if (key.length === 0) throw new Error('malformed bundle.delivered audit attributes');
    merged.set(key, merged.get(key) === 1 || ownFolder === 1 ? 1 : 0);
  };
  for (const { key, source } of entries) {
    if (key !== undefined) add(key, isNonOwnSecretSource(source) ? 0 : 1);
    const sharedTarget = parseSharedRefSource(source);
    if (sharedTarget !== undefined) add(sharedTarget, 0);
  }
  return [...merged].map(([key, ownFolder]) => ({ key, ownFolder }));
}

/**
 * Projects one delivery's secret attributes via `mergeBundleDeliveredKeys`; accepts both the
 * pre-encoded triple from `encodeBundleDeliveredSecretAttributes` and parsed audit attributes.
 * Malformed attributes throw so live writes, backfill and delete-gate scans all fail closed.
 */
export function projectBundleDeliveredAttributes(
  attributes: unknown
): Array<BundleDeliveredKeyProjection> {
  if (typeof attributes !== 'object' || attributes === null || Array.isArray(attributes)) {
    throw new Error('malformed bundle.delivered audit attributes');
  }
  const record = attributes as Record<string, unknown>;
  const secrets: unknown = record.secrets;
  if (!Array.isArray(secrets)) throw new Error('malformed bundle.delivered audit attributes');
  const secretCount: unknown = record.secretCount;
  if (
    secretCount !== undefined &&
    (typeof secretCount !== 'number' ||
      !Number.isInteger(secretCount) ||
      secretCount !== secrets.length)
  ) {
    throw new Error('malformed bundle.delivered audit attributes');
  }
  const sourcesRaw: unknown = record.sources;
  if (sourcesRaw !== undefined && !Array.isArray(sourcesRaw)) {
    throw new Error('malformed bundle.delivered audit attributes');
  }
  const sources: unknown[] = sourcesRaw ?? [];
  const entries: Array<{ key?: string; source?: string }> = secrets.map((entry, index) => {
    if (typeof entry !== 'string') throw new Error('malformed bundle.delivered audit attributes');
    const separator = entry.indexOf(':');
    if (separator <= 0) throw new Error('malformed bundle.delivered audit attributes');
    return { key: entry.slice(0, separator), source: sources[index] as string | undefined };
  });
  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index];
    if (typeof source !== 'string') throw new Error('malformed bundle.delivered audit attributes');
    if (index >= secrets.length) entries.push({ source });
  }
  return mergeBundleDeliveredKeys(entries);
}

const deliveredKeyValuesJsonByAttributes = new WeakMap<BundleDeliveredSecretAttributes, string>();

/**
 * Serialized `json_each` payload for one encoded attribute set, computed once and reused across
 * repeat deliveries of a cached bundle; parse/encode is the only place a malformed event throws.
 */
function cachedBundleDeliveredKeyValuesJson(attributes: BundleDeliveredSecretAttributes): string {
  const cached = deliveredKeyValuesJsonByAttributes.get(attributes);
  if (cached !== undefined) return cached;
  const valuesJson = bundleDeliveredKeyValuesJson(projectBundleDeliveredAttributes(attributes));
  deliveredKeyValuesJsonByAttributes.set(attributes, valuesJson);
  return valuesJson;
}

/**
 * Projects one delivery event via `projectBundleDeliveredAttributes`; malformed attributes throw so
 * backfill fails closed, and non-delivery events project to nothing.
 */
export function projectBundleDeliveredKeys(event: AuditEvent): Array<BundleDeliveredKeyProjection> {
  if (event.type !== BUNDLE_DELIVERED_EVENT_TYPE) return [];
  return projectBundleDeliveredAttributes(event.data?.attributes);
}

/** How long relayed rows stay, and how often the log prunes them. */
export type AuditLogRetention = { retentionMs: number; pruneIntervalMs: number };

/** The local delivery tail `deliveryTail` and its indexed form return to the delete gate. */
export type DeliveryTail = {
  deliveriesNamingKey: number;
  unrelayedCount: number;
  scannedAll: boolean;
  /** Highest sequence this producer ever emitted (0 when it never has). */
  producerHighSeq: number;
  /** The contiguous scanned suffix: every retained row in [scannedFromSeq, scannedMaxSeq] was scanned. */
  scannedFromSeq: number;
  scannedMaxSeq: number;
};

export class AlarmTracker {
  #known = false;
  #alarmAt: number | null = null;
  #generation = 0;
  #queue: Promise<void> = Promise.resolve();
  readonly #storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  clear(): void {
    this.#generation += 1;
    this.#known = false;
    this.#alarmAt = null;
  }

  #serialize(operation: () => Promise<void>): Promise<void> {
    const result = this.#queue.then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined
    );
    this.#queue = tail;
    return result;
  }

  scheduleAt(at: number): Promise<void> {
    return this.#serialize(async () => {
      const generation = this.#generation;
      if (
        this.#known &&
        this.#alarmAt !== null &&
        this.#alarmAt <= at &&
        this.#alarmAt > Date.now()
      ) {
        return;
      }
      try {
        const armed = await scheduleAlarmAt(this.#storage, at);
        if (this.#generation === generation) {
          this.#known = true;
          this.#alarmAt = armed;
        }
      } catch (error) {
        this.clear();
        throw error;
      }
    });
  }

  replaceAt(at: number): Promise<void> {
    return this.#serialize(async () => {
      const generation = this.#generation;
      try {
        await replaceAlarmAt(this.#storage, at);
        if (this.#generation === generation) {
          this.#known = true;
          this.#alarmAt = at;
        }
      } catch (error) {
        this.clear();
        throw error;
      }
    });
  }
}

/**
 * One Durable Object's audit stream: rows appended in the call that performs the action, relayed
 * to the audit queue in order, and deleted a retention period (7 days unless the owner sets
 * another) after the queue accepted them.
 */
export class AuditLog {
  private readonly db: DrizzleSqliteDODatabase;
  #latestSeq: number | undefined;
  #relayedSeq: number | undefined;
  #checkpoint: number | undefined;
  #hasLiveSuffix: boolean | undefined;
  /** Lowest sequence validated by this isolate under the current `AuditEventSchema`. */
  #validatedFromSeq: number | null = null;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly queue: Queue,
    private readonly retention: AuditLogRetention = {
      retentionMs: AUDIT_RETENTION_MS,
      pruneIntervalMs: PRUNE_INTERVAL_MS,
    }
  ) {
    this.db = drizzle(storage);
  }

  #invalidateCaches(): void {
    this.#latestSeq = undefined;
    this.#relayedSeq = undefined;
    this.#checkpoint = undefined;
    this.#hasLiveSuffix = undefined;
    this.#validatedFromSeq = null;
  }

  #markValidated(seq: number): void {
    if (this.#validatedFromSeq === null || seq < this.#validatedFromSeq) {
      this.#validatedFromSeq = seq;
    }
  }

  #seedLatestSeq(): number {
    if (this.#latestSeq !== undefined) return this.#latestSeq;
    const newest = selectLatestAuditSeq(this.storage);
    this.#latestSeq = Math.max(this.watermark(), newest ?? 0);
    return this.#latestSeq;
  }

  #insertJson(eventJson: string): number {
    const seq = insertAuditEvent(this.storage, eventJson, Date.now());
    this.#latestSeq = seq;
    this.#markValidated(seq);
    return seq;
  }

  /** Appends one event to `stream`, or throws; the caller's action fails with it (design 8.1). */
  async append(stream: string, event: AuditEvent): Promise<void> {
    try {
      const eventJson = await assertRelayableSerialized(stream, event, {
        prevalidated: isValidatedAuditEvent(event),
      });
      this.#insertJson(eventJson);
    } catch (error) {
      this.#invalidateCaches();
      throw error;
    }
  }

  /** Prepares audit inserts for the caller to commit with its state in a synchronous transaction. */
  async prepareAppend(stream: string, events: readonly AuditEvent[]): Promise<() => void> {
    let eventJsons: string[];
    try {
      eventJsons = await Promise.all(
        events.map(event =>
          assertRelayableSerialized(stream, event, {
            prevalidated: isValidatedAuditEvent(event),
          })
        )
      );
    } catch (error) {
      this.#invalidateCaches();
      throw error;
    }
    return () => {
      try {
        // The caller commits this closure inside its own transaction: never publish a
        // `#latestSeq` the transaction can still roll back. Clearing it leaves the next
        // read to reseed from committed rows only.
        this.#latestSeq = undefined;
        for (const eventJson of eventJsons) {
          this.#markValidated(insertAuditEvent(this.storage, eventJson, Date.now()));
        }
      } catch (error) {
        this.#invalidateCaches();
        throw error;
      }
    };
  }

  /**
   * BundleDO's append: the audit row, its `bundle_delivered_key` projection and the
   * checkpoint advance commit in one synchronous SQLite transaction, so a delivery the
   * caller already refused (audit write failed) never leaves a half-indexed row, and a
   * committed delivery is never missing from the index. The checkpoint advances only
   * when it already covered every prior sequence (`seq - 1`, or the previous retained
   * maximum when the top rows were pruned): with an unindexed gap behind it the
   * checkpoint stays behind and bounded backfill catches up cleanly.
   */
  async appendBundleDelivery(
    stream: string,
    event: AuditEvent,
    options?: {
      onCommit?: (seq: number, now: number) => void;
    }
  ): Promise<number> {
    const kv = this.storage.kv;
    let finalCheckpoint: number | undefined;
    let finalHasLiveSuffix: boolean | undefined;
    let insertedSeq = 0;
    try {
      const eventJson = await assertRelayableSerialized(stream, event, {
        prevalidated: isValidatedAuditEvent(event),
      });
      const encodedAttributes = bundleDeliveredSecretAttributesOf(event);
      const valuesJson =
        encodedAttributes !== undefined
          ? cachedBundleDeliveredKeyValuesJson(encodedAttributes)
          : bundleDeliveredKeyValuesJson(projectBundleDeliveredKeys(event));
      insertedSeq = this.storage.transactionSync(() => {
        const now = Date.now();
        const checkpoint = this.#checkpoint ?? kv.get<number>(BUNDLE_DELIVERED_KEY_CHECKPOINT) ?? 0;
        this.#checkpoint = checkpoint;
        const inserted = insertAuditEvent(this.storage, eventJson, now);
        this.insertDeliveredKeysJson(inserted, valuesJson);
        finalCheckpoint = checkpoint;
        finalHasLiveSuffix = this.#hasLiveSuffix;
        // `seq` is autoincrement, so `checkpoint === inserted - 1` proves no unindexed row
        // exists below `inserted` without an extra SQL read on the steady-state hot path.
        let contiguous = checkpoint === inserted - 1;
        let previousSeq = inserted - 1;
        if (!contiguous) {
          const previous = this.storage.sql
            .exec<{ seq: number }>(
              'SELECT seq FROM audit_event WHERE seq < ? ORDER BY seq DESC LIMIT 1',
              inserted
            )
            .toArray()[0];
          previousSeq = previous?.seq ?? 0;
          contiguous = checkpoint === previousSeq;
        }
        if (contiguous) {
          kv.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, inserted);
          finalCheckpoint = inserted;
          if (this.#hasLiveSuffix !== false) {
            kv.delete(BUNDLE_DELIVERED_KEY_LIVE_SUFFIX);
          }
          finalHasLiveSuffix = false;
        } else {
          const suffix = readLiveIndexedSuffix(kv);
          if (suffix !== undefined && (suffix.end === inserted - 1 || suffix.end === previousSeq)) {
            kv.put(BUNDLE_DELIVERED_KEY_LIVE_SUFFIX, { start: suffix.start, end: inserted });
          } else {
            kv.put(BUNDLE_DELIVERED_KEY_LIVE_SUFFIX, {
              start: inserted,
              end: inserted,
            });
          }
          finalHasLiveSuffix = true;
        }
        options?.onCommit?.(inserted, now);
        return inserted;
      });
    } catch (error) {
      this.#invalidateCaches();
      throw error;
    }
    this.#latestSeq = insertedSeq;
    this.#markValidated(insertedSeq);
    if (finalCheckpoint !== undefined) this.#checkpoint = finalCheckpoint;
    if (finalHasLiveSuffix !== undefined) this.#hasLiveSuffix = finalHasLiveSuffix;
    return insertedSeq;
  }

  /**
   * One bounded backfill slice: indexes up to `maxRows` audit rows past the checkpoint
   * in a single transaction and advances the checkpoint to the last scanned sequence.
   * A short slice scanned to the end of the retained log, so the checkpoint jumps to
   * `producerHighSeq` over any pruned gaps and the slice reports `done`. A malformed
   * delivery row throws: the whole slice rolls back, the checkpoint stays behind, and
   * `deliveryTailIndexed` keeps falling back to the capped scan (fail closed).
   */
  backfillDeliveredKeys(
    maxRows = 500,
    maxKeys = Number.POSITIVE_INFINITY
  ): { done: boolean; checkpoint: number; indexedKeys: number } {
    if (!Number.isInteger(maxRows) || maxRows < 1) {
      throw new RangeError('backfillDeliveredKeys maxRows must be a positive integer');
    }
    if (maxKeys !== Number.POSITIVE_INFINITY && (!Number.isInteger(maxKeys) || maxKeys < 1)) {
      throw new RangeError('backfillDeliveredKeys maxKeys must be a positive integer');
    }
    const kv = this.storage.kv;
    let result: { done: boolean; checkpoint: number; indexedKeys: number };
    try {
      result = this.storage.transactionSync(() => {
        const rawCheckpoint = this.#checkpoint ?? kv.get<number>(BUNDLE_DELIVERED_KEY_CHECKPOINT);
        let checkpoint = rawCheckpoint ?? 0;
        let suffix = readLiveIndexedSuffix(kv);
        if (suffix !== undefined && suffix.start <= checkpoint) {
          kv.delete(BUNDLE_DELIVERED_KEY_LIVE_SUFFIX);
          if (suffix.end > checkpoint) {
            checkpoint = suffix.end;
            kv.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, checkpoint);
          }
          suffix = undefined;
        }
        // Scan only the fixed unindexed gap `(checkpoint, suffix.start)` when a contiguous
        // live-indexed suffix exists, so physical SQLite reads stay strictly bounded by `maxRows`
        // regardless of how many live deliveries (including zero-key ones) arrive after cutover.
        const cursor =
          suffix !== undefined
            ? this.storage.sql.exec<{ seq: number; event: string }>(
                'SELECT seq, event FROM audit_event WHERE seq > ? AND seq < ? ORDER BY seq ASC LIMIT ?',
                checkpoint,
                suffix.start,
                maxRows
              )
            : this.storage.sql.exec<{ seq: number; event: string }>(
                'SELECT seq, event FROM audit_event WHERE seq > ? ORDER BY seq ASC LIMIT ?',
                checkpoint,
                maxRows
              );
        let scanned = checkpoint;
        let indexedKeys = 0;
        let fetchedRows = 0;
        for (const row of cursor) {
          fetchedRows += 1;
          const parsed: unknown = JSON.parse(row.event);
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            throw new Error('malformed audit event');
          }
          // `projectBundleDeliveredKeys` validates `type` and every `data.attributes` field at runtime.
          const projected = projectBundleDeliveredKeys(parsed as AuditEvent);
          if (fetchedRows > 1 && indexedKeys + projected.length > maxKeys) {
            kv.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, scanned);
            return { done: false, checkpoint: scanned, indexedKeys };
          }
          this.insertDeliveredKeys(row.seq, projected);
          indexedKeys += projected.length;
          scanned = row.seq;
        }
        if (fetchedRows < maxRows) {
          if (suffix !== undefined) {
            kv.delete(BUNDLE_DELIVERED_KEY_LIVE_SUFFIX);
            const high = this.producerHighSeq();
            if (high <= suffix.end) {
              if (rawCheckpoint === undefined || high !== checkpoint) {
                kv.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, high);
              }
              return { done: true, checkpoint: high, indexedKeys };
            }
            // An unindexed rollback writer appended past `suffix.end`: advance through the
            // proven suffix and let the next bounded slice index `(suffix.end, high]`.
            kv.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, suffix.end);
            return { done: false, checkpoint: suffix.end, indexedKeys };
          }
          const high = this.producerHighSeq();
          if (rawCheckpoint === undefined || high !== checkpoint) {
            kv.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, high);
          }
          return { done: true, checkpoint: high, indexedKeys };
        }
        kv.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, scanned);
        return { done: false, checkpoint: scanned, indexedKeys };
      });
    } catch (error) {
      this.#invalidateCaches();
      throw error;
    }
    this.#checkpoint = result.checkpoint;
    this.#hasLiveSuffix = readLiveIndexedSuffix(kv) !== undefined;
    return result;
  }

  private insertDeliveredKeys(seq: number, rows: readonly BundleDeliveredKeyProjection[]): void {
    if (rows.length === 0) return;
    this.insertDeliveredKeysJson(seq, bundleDeliveredKeyValuesJson(rows));
  }

  private insertDeliveredKeysJson(seq: number, valuesJson: string): void {
    if (valuesJson === '{}') return;
    this.storage.sql.exec(
      `INSERT OR IGNORE INTO bundle_delivered_key (seq, key, own_folder)
       SELECT ?, key, atom FROM json_each(?)`,
      seq,
      valuesJson
    );
  }

  /** Highest sequence this producer ever emitted (0 when it never has). */
  producerHighSeq(): number {
    return this.#seedLatestSeq();
  }

  /**
   * The audit rows waiting past the relay watermark, in O(1): `pruneIfDue` never deletes rows past
   * the watermark and `seq` is an autoincrement primary key, so the backlog equals `latestSeq - watermark`
   * (two single-row index reads instead of a range scan).
   */
  unrelayedCount(): number {
    const latest = this.#seedLatestSeq();
    const relayed = this.#relayedSeq ?? this.watermark();
    return Math.max(0, latest - relayed);
  }

  /** Sends unrelayed rows as batches of `stream`; throws when the queue refuses one. */
  async relay(stream: string, options?: { maxBatches?: number }): Promise<number> {
    try {
      let validatedThroughSeq = 0;
      let fetchedBatches = 0;
      const maxBatches = options?.maxBatches;
      return await relayAudit<string>({
        store: {
          nextRows: (afterSeq, limit) => {
            if (maxBatches !== undefined && fetchedBatches >= maxBatches) return [];
            fetchedBatches += 1;
            return selectAuditEventRelayRows(this.storage, afterSeq, limit);
          },
          watermark: () => this.watermark(),
          advanceWatermark: toSeq => this.#advanceWatermark(toSeq),
        },
        stream,
        encode: ({ stream: batchStream, fromSeq, toSeq, rows }) => {
          // Rows written before this isolate started may come from an older schema or build:
          // revalidate each row at most once (never again when `relayAudit` splits an oversized
          // batch) so an unrelayable row fails closed without multiplying CPU work on splits.
          if (
            (this.#validatedFromSeq === null || fromSeq < this.#validatedFromSeq) &&
            toSeq > validatedThroughSeq
          ) {
            for (const raw of rows) AuditEventSchema.parse(JSON.parse(raw));
            validatedThroughSeq = toSeq;
          }
          return encodePrevalidatedAuditBatchJson({
            stream: batchStream,
            fromSeq,
            toSeq,
            rawEventJsons: rows,
          });
        },
        send: async bytes => {
          await this.queue.send(bytes, { contentType: 'bytes' });
        },
      });
    } catch (error) {
      this.#invalidateCaches();
      throw error;
    }
  }

  #advanceWatermark(toSeq: number): void {
    advanceAuditWatermark(this.storage, toSeq);
    this.#relayedSeq = toSeq;
  }

  /**
   * The local delivery tail for the secret-CRUD delete gate: deliveries naming `key`
   * among every row past the relay watermark (unrelayed, any age) PLUS every row —
   * relayed or not — newer than `sinceMs`. The caller passes a fixed local safety
   * window (24 h), never an Axiom-derived watermark: queue acceptance only proves the
   * relay accepted a batch, not that Axiom has ingested it, and the aggregate Axiom
   * watermark is over other workloads' streams anyway. Bounded: past the row cap the
   * scan reports `scannedAll: false` so the caller fails closed.
   */
  deliveryTail(key: string, sinceMs: number, ownFolderOnly = false): DeliveryTail {
    return this.#deliveryTailScan(key, sinceMs, ownFolderOnly, this.#deliveryTailHead());
  }

  /**
   * Reads the relay watermark and newest retained sequence once, so callers that need both
   * (the capped scan and the indexed form) never duplicate SQLite lookups.
   */
  #deliveryTailHead(): { watermark: number; newestSeq: number; producerHighSeq: number } {
    const watermark = this.watermark();
    const newestSeq = selectLatestAuditSeq(this.storage) ?? 0;
    return { watermark, newestSeq, producerHighSeq: Math.max(watermark, newestSeq) };
  }

  #deliveryTailScan(
    key: string,
    sinceMs: number,
    ownFolderOnly: boolean,
    head: { watermark: number; newestSeq: number; producerHighSeq: number }
  ): DeliveryTail {
    const { watermark, newestSeq, producerHighSeq } = head;
    const range = this.#deliveryTailRange(watermark, sinceMs, newestSeq);
    const rows =
      range === undefined
        ? []
        : this.db
            .select({ seq: auditEvent.seq, eventText: sql<string>`${auditEvent.event}` })
            .from(auditEvent)
            .where(
              and(
                between(auditEvent.seq, range.scannedFromSeq, range.scannedMaxSeq),
                or(gt(auditEvent.seq, watermark), gt(auditEvent.createdAt, sinceMs))
              )
            )
            .orderBy(asc(auditEvent.seq))
            .limit(5_001)
            .all();
    const scannedFromSeq = rows.length > 0 ? rows[0].seq : watermark + 1;
    const scannedMaxSeq = rows.length > 0 ? rows[rows.length - 1].seq : watermark;
    // The scanned set must be the whole retained suffix it claims: a retained row inside
    // the range that the scan skipped (clock regression across the 24 h edge) fails closed.
    let contiguous = true;
    if (rows.length > 0 && rows.length <= 5_000) {
      const retained = this.db
        .select({ n: count() })
        .from(auditEvent)
        .where(between(auditEvent.seq, scannedFromSeq, scannedMaxSeq))
        .get();
      contiguous = retained !== undefined && retained.n === rows.length;
    }
    let deliveriesNamingKey = 0;
    let unrelayedCount = 0;
    let allWellFormed = true;
    // Past the cap the caller fails closed on `scannedAll: false`; do not spend the parse.
    const capped = rows.length > 5_000;
    for (const row of rows) {
      if (row.seq > watermark) unrelayedCount += 1;
      if (capped) continue;
      const raw = row.eventText;
      // Every stored event is a JSON object. A plain object that cannot mention the delivery
      // type or use a `\u` escape cannot be a delivery event, so skip the parse entirely.
      if (
        (raw === '{}' || (raw.startsWith('{"') && raw.endsWith('}'))) &&
        !raw.includes(BUNDLE_DELIVERED_EVENT_TYPE) &&
        !raw.includes('\\u')
      ) {
        continue;
      }
      try {
        const event: unknown = JSON.parse(raw);
        if (typeof event !== 'object' || event === null || Array.isArray(event)) {
          allWellFormed = false;
          continue;
        }
        const typed = event as AuditEvent;
        if (typed.type !== BUNDLE_DELIVERED_EVENT_TYPE) continue;
        const projected = projectBundleDeliveredKeys(typed);
        if (
          projected.some(entry => entry.key === key && (!ownFolderOnly || entry.ownFolder === 1))
        ) {
          deliveriesNamingKey += 1;
        }
      } catch {
        // Fail closed on any malformed delivery row so the delete gate never treats an
        // unreadable delivery record as zero reads.
        allWellFormed = false;
      }
    }
    return {
      deliveriesNamingKey,
      unrelayedCount,
      scannedAll: rows.length <= 5_000 && contiguous && allWellFormed,
      producerHighSeq,
      scannedFromSeq,
      scannedMaxSeq,
    };
  }

  /**
   * The active sequence window for a delivery tail: every row with `seq > watermark` (unrelayed)
   * or `created_at > sinceMs` (recent). Resolves each side with its own index seek — the
   * `created_at` covering index for the recent rows and the primary key for the unrelayed suffix —
   * so retained history older than the window is never scanned.
   */
  #deliveryTailRange(
    watermark: number,
    sinceMs: number,
    newestSeq: number
  ): { scannedFromSeq: number; scannedMaxSeq: number } | undefined {
    const firstUnrelayed = this.db
      .select({ seq: auditEvent.seq })
      .from(auditEvent)
      .where(gt(auditEvent.seq, watermark))
      .orderBy(asc(auditEvent.seq))
      .limit(1)
      .get();
    const recent = this.db
      .select({
        minSeq: sql<number | null>`min(${auditEvent.seq})`,
        maxSeq: sql<number | null>`max(${auditEvent.seq})`,
      })
      .from(auditEvent)
      .where(gt(auditEvent.createdAt, sinceMs))
      .get();
    let scannedFromSeq = recent?.minSeq ?? null;
    if (
      firstUnrelayed !== undefined &&
      (scannedFromSeq === null || firstUnrelayed.seq < scannedFromSeq)
    ) {
      scannedFromSeq = firstUnrelayed.seq;
    }
    let scannedMaxSeq = recent?.maxSeq ?? null;
    if (newestSeq > watermark) {
      scannedMaxSeq = scannedMaxSeq === null ? newestSeq : Math.max(scannedMaxSeq, newestSeq);
    }
    return scannedFromSeq === null || scannedMaxSeq === null
      ? undefined
      : { scannedFromSeq, scannedMaxSeq };
  }

  /**
   * The indexed form of `deliveryTail`, with the same return shape. Ready only when the
   * checkpoint has caught up to `producerHighSeq` (every emitted row is indexed); until
   * then it delegates to the capped scan, so the delete gate fails closed exactly as
   * before while backfill runs. When ready, the matching range is read off the retained
   * rows' MIN/MAX sequence, hits are counted by joining the index (exact key, optional
   * own-folder), and `scannedAll` reuses the clock-regression semantics of `deliveryTail`:
   * a retained row inside the claimed range that the match condition skipped (past the
   * watermark edge by age, `seq <= watermark AND created_at <= sinceMs`) is a hole.
   */
  deliveryTailIndexed(key: string, sinceMs: number, ownFolderOnly = false): DeliveryTail {
    const kv = this.storage.kv;
    const head = this.#deliveryTailHead();
    const { watermark, newestSeq, producerHighSeq } = head;
    const checkpoint = kv.get<number>(BUNDLE_DELIVERED_KEY_CHECKPOINT) ?? 0;
    if (checkpoint !== producerHighSeq) {
      return this.#deliveryTailScan(key, sinceMs, ownFolderOnly, head);
    }
    const unrelayedCount = Math.max(0, producerHighSeq - watermark);
    const range = this.#deliveryTailRange(watermark, sinceMs, newestSeq);
    if (range === undefined) {
      return {
        deliveriesNamingKey: 0,
        unrelayedCount,
        scannedAll: true,
        producerHighSeq,
        scannedFromSeq: watermark + 1,
        scannedMaxSeq: watermark,
      };
    }
    const scannedFromSeq = range.scannedFromSeq;
    const scannedMaxSeq = range.scannedMaxSeq;
    const conditions = [
      eq(bundleDeliveredKey.key, key),
      between(bundleDeliveredKey.seq, scannedFromSeq, scannedMaxSeq),
      or(gt(auditEvent.seq, watermark), gt(auditEvent.createdAt, sinceMs)),
    ];
    if (ownFolderOnly) conditions.push(eq(bundleDeliveredKey.ownFolder, 1));
    const counted = this.db
      .select({ n: count() })
      .from(bundleDeliveredKey)
      .innerJoin(auditEvent, eq(bundleDeliveredKey.seq, auditEvent.seq))
      .where(and(...conditions))
      .get();
    // Bound the hole probe to the PK range at or below the watermark so SQLite walks only
    // the active window instead of using the old `created_at <= sinceMs` index range.
    const holeMaxSeq = Math.min(scannedMaxSeq, watermark);
    const holeRow =
      scannedFromSeq > holeMaxSeq
        ? undefined
        : this.db
            .select({ seq: auditEvent.seq })
            .from(auditEvent)
            .where(
              and(
                between(auditEvent.seq, scannedFromSeq, holeMaxSeq),
                lte(auditEvent.createdAt, sinceMs)
              )
            )
            .limit(1)
            .get();
    return {
      deliveriesNamingKey: counted?.n ?? 0,
      unrelayedCount,
      scannedAll: holeRow === undefined,
      producerHighSeq,
      scannedFromSeq,
      scannedMaxSeq,
    };
  }

  /** Newest retained row's append time, or null when the log holds no row at all. */
  lastEventAt(): number | null {
    const newest = this.db
      .select({ createdAt: auditEvent.createdAt })
      .from(auditEvent)
      .orderBy(desc(auditEvent.createdAt))
      .limit(1)
      .get();
    return newest?.createdAt ?? null;
  }

  hasUnrelayed(): boolean {
    return (
      this.db
        .select({ seq: auditEvent.seq })
        .from(auditEvent)
        .where(gt(auditEvent.seq, this.watermark()))
        .limit(1)
        .get() !== undefined
    );
  }

  hasRows(): boolean {
    return this.db.select({ seq: auditEvent.seq }).from(auditEvent).limit(1).get() !== undefined;
  }

  /**
   * When this log next needs the alarm: the relay retry after a failed relay, the relay delay for
   * unrelayed rows, else the oldest row's expiry (matching the strict `created_at < now - retention`
   * delete predicate) gated by the prune cooldown and floored past `now` so a batch-capped prune
   * continues one second later. Null: the log has no work.
   */
  nextAlarmAt(now: number, relayFailed: boolean): number | null {
    if (this.hasUnrelayed()) return now + (relayFailed ? RELAY_RETRY_MS : RELAY_DELAY_MS);
    const oldest = readOldestAuditEvent(this.storage);
    if (oldest === undefined) return null;
    return Math.max(
      now + 1_000,
      oldest.created_at + this.retention.retentionMs + 1,
      this.nextPruneAt()
    );
  }

  /** When the next prune is due; a log that never pruned is due now. */
  nextPruneAt(): number {
    const prunedAt = readAuditPruneAt(this.storage);
    return prunedAt === null ? 0 : prunedAt + this.retention.pruneIntervalMs;
  }

  /**
   * Deletes relayed rows older than the retention, at most once per prune interval. Each
   * statement touches one bounded primary-key range from the oldest row, and rows only age in
   * sequence order, so the walk stops at the first range that still holds a young row. A prune
   * that reaches its batch bound leaves the interval unrecorded and runs again on the next alarm.
   * A row past the watermark (not yet relayed) is never deleted.
   */
  pruneIfDue(now: number): void {
    pruneAuditEventsIfDue(this.storage, now, {
      retentionMs: this.retention.retentionMs,
      pruneIntervalMs: this.retention.pruneIntervalMs,
    });
  }

  pruneBundleDeliveredKeysIfDue(
    now: number,
    maxChildKeys = 5_000
  ): { pruned: boolean; more: boolean } {
    if (!Number.isInteger(maxChildKeys) || maxChildKeys < 1) {
      throw new RangeError('pruneBundleDeliveredKeysIfDue maxChildKeys must be a positive integer');
    }
    try {
      const cutoff = now - this.retention.retentionMs;
      const watermark = this.watermark();
      // One-row probe first: when the oldest row is unrelayed or still within retention, no
      // parent scan runs at all (the common 0-expired prune touches exactly one row).
      const oldest = this.storage.sql
        .exec<{ seq: number; created_at: number }>(
          'SELECT seq, created_at FROM audit_event ORDER BY seq ASC LIMIT 1'
        )
        .toArray()[0];
      if (oldest === undefined || oldest.seq > watermark || oldest.created_at >= cutoff) {
        recordAuditPrune(this.storage, now);
        return { pruned: false, more: false };
      }
      // Bound eligible parents to a small primary-key range before joining child rows, so even
      // the widest deliveries aggregate at most 200 parents instead of a 5,000-row batch.
      // Current policy lists cap at 256 secrets and the bundle contract at 1,024 secrets, each
      // projecting at most its own key plus one shared-target key (up to 2,048 keys). Always
      // include the oldest eligible parent (`rn = 1`) so a single parent above `maxChildKeys`
      // still makes forward progress.
      const eligibleTo = Math.min(watermark, oldest.seq + 200 - 1);
      const selected = this.storage.sql
        .exec<{ seq: number }>(
          `WITH eligible AS (
             SELECT seq
             FROM audit_event
             WHERE seq BETWEEN ? AND ? AND created_at < ?
             ORDER BY seq ASC
           ),
           counted AS (
             SELECT e.seq AS seq,
                    ROW_NUMBER() OVER (ORDER BY e.seq ASC) AS rn,
                    SUM(COUNT(k.seq)) OVER (ORDER BY e.seq ASC) AS cum
             FROM eligible e
             LEFT JOIN bundle_delivered_key k ON k.seq = e.seq
             GROUP BY e.seq
           )
           SELECT seq FROM counted WHERE rn = 1 OR cum <= ? ORDER BY seq ASC`,
          oldest.seq,
          eligibleTo,
          cutoff,
          maxChildKeys
        )
        .toArray();
      const lastSeq = selected.length > 0 ? selected[selected.length - 1].seq : eligibleTo;
      let more = false;
      this.storage.transactionSync(() => {
        if (selected.length > 0) {
          this.storage.sql.exec(
            `DELETE FROM bundle_delivered_key WHERE seq IN (
               SELECT seq FROM audit_event WHERE seq BETWEEN ? AND ? AND created_at < ?
             )`,
            selected[0].seq,
            lastSeq,
            cutoff
          );
          this.storage.sql.exec(
            'DELETE FROM audit_event WHERE seq BETWEEN ? AND ? AND created_at < ?',
            selected[0].seq,
            lastSeq,
            cutoff
          );
        }
        // One-row primary-key lookup past the deleted range decides whether more is due; the
        // prune interval is recorded in the same transaction only when nothing remains.
        const next = this.storage.sql
          .exec<{ created_at: number }>(
            'SELECT created_at FROM audit_event WHERE seq > ? AND seq <= ? ORDER BY seq ASC LIMIT 1',
            lastSeq,
            watermark
          )
          .toArray()[0];
        more = next !== undefined && next.created_at < cutoff;
        if (!more) recordAuditPrune(this.storage, now);
      });
      return { pruned: selected.length > 0, more };
    } catch (error) {
      this.#invalidateCaches();
      throw error;
    }
  }

  private watermark(): number {
    const relayed = readAuditWatermark(this.storage);
    this.#relayedSeq = relayed;
    return relayed;
  }
}

export { isStalePastAlarm, shouldReplaceAlarm, STALE_ALARM_GRACE_MS };

/**
 * Brings the object's alarm forward to `at`, never past a live earlier one; null leaves it.
 * A stored alarm further in the past than `STALE_ALARM_GRACE_MS` is treated as abandoned and
 * overwritten so an object never strands with an unfireable past alarm.
 */
export async function scheduleAlarmAt(
  storage: DurableObjectStorage,
  at: number | null
): Promise<number> {
  if (at === null) return (await storage.getAlarm()) ?? 0;
  return armAlarmAt(storage, at);
}
