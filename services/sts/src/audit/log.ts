import {
  AuditEventSchema,
  assertRelayableSerialized,
  encodePrevalidatedAuditBatchJson,
  relayAudit,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import { and, asc, between, count, desc, eq, gt, lt, lte, or, sql } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import {
  AUDIT_RETENTION_MS,
  PRUNE_INTERVAL_MS,
  RELAY_DELAY_MS,
  RELAY_RETRY_MS,
} from '../constants';
import { auditEvent, auditPrune, auditWatermark } from '../db/audit-tables';
import { bundleDeliveredKey } from '../db/bundle-schema';
import { isValidatedAuditEvent } from './events';

/** Rows deleted per statement, and statements per prune, so one alarm stays short. */
const PRUNE_BATCH_ROWS = 5_000;
const PRUNE_MAX_BATCHES = 10;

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

/** The `json_each` values `insertDeliveredKeys` binds for `rows`, as one JSON string. */
export function bundleDeliveredKeyValuesJson(
  rows: readonly BundleDeliveredKeyProjection[]
): string {
  return JSON.stringify(rows.map(row => [row.key, row.ownFolder]));
}

/**
 * Projects one event onto the delivered-key index. A `secrets[i]` entry (`<key>:<version>`)
 * contributes its key with `ownFolder: 0` only for a direct shared fallback
 * (`sources[i] === 'shared'`) or a group-folder delivery (`sources[i] === 'group'`);
 * missing, short or `'unknown'` provenance counts as own-folder (fail closed, exactly like
 * `deliveryTail`). Each `ref:/shared/<key>` source independently contributes that key with
 * `ownFolder: 0`. Duplicate keys merge with logical OR, so one event contributes at most one row per key. Non-delivery events project to nothing.
 * A delivery whose attributes are unreadable (no secret list, a non-string entry, a name
 * with no `:` separator, a non-string source) throws: backfill must fail closed on it
 * rather than swallow it as zero hits.
 */
export function projectBundleDeliveredKeys(event: AuditEvent): Array<BundleDeliveredKeyProjection> {
  if (event.type !== 'ai.kilo.sts.bundle.delivered') return [];
  const attributes: unknown = event.data?.attributes;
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
  for (const source of sources) {
    if (typeof source !== 'string') {
      throw new Error('malformed bundle.delivered audit attributes');
    }
  }
  const merged = new Map<string, 0 | 1>();
  const add = (key: string, ownFolder: 0 | 1): void => {
    if (key.length === 0) throw new Error('malformed bundle.delivered audit attributes');
    merged.set(key, merged.get(key) === 1 || ownFolder === 1 ? 1 : 0);
  };
  secrets.forEach((entry, index) => {
    if (typeof entry !== 'string') {
      throw new Error('malformed bundle.delivered audit attributes');
    }
    const separator = entry.indexOf(':');
    if (separator <= 0) throw new Error('malformed bundle.delivered audit attributes');
    add(
      entry.slice(0, separator),
      sources[index] === 'shared' || sources[index] === 'group' ? 0 : 1
    );
  });
  for (const source of sources) {
    const text = source as string;
    if (text.startsWith('ref:/shared/')) add(text.slice('ref:/shared/'.length), 0);
  }
  return [...merged].map(([key, ownFolder]) => ({ key, ownFolder }));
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
  readonly #storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  clear(): void {
    this.#known = false;
    this.#alarmAt = null;
  }

  async scheduleAt(at: number): Promise<void> {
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
      this.#known = true;
      this.#alarmAt = armed;
    } catch (error) {
      this.clear();
      throw error;
    }
  }

  async replaceAt(at: number): Promise<void> {
    try {
      await this.#storage.setAlarm(at);
      this.#known = true;
      this.#alarmAt = at;
    } catch (error) {
      this.clear();
      throw error;
    }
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
    const newest = this.db
      .select({ seq: auditEvent.seq })
      .from(auditEvent)
      .orderBy(desc(auditEvent.seq))
      .limit(1)
      .get();
    this.#latestSeq = Math.max(this.watermark(), newest?.seq ?? 0);
    return this.#latestSeq;
  }

  #insertJson(eventJson: string): number {
    const rows = this.storage.sql
      .exec<{ seq: number }>(
        'INSERT INTO audit_event (event, created_at) VALUES (?, ?) RETURNING seq',
        eventJson,
        Date.now()
      )
      .toArray();
    const seq = rows[0].seq;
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
          const inserted = this.storage.sql
            .exec<{ seq: number }>(
              'INSERT INTO audit_event (event, created_at) VALUES (?, ?) RETURNING seq',
              eventJson,
              Date.now()
            )
            .toArray()[0];
          if (inserted !== undefined) this.#markValidated(inserted.seq);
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
    kv?: DurableObjectStorage['kv'],
    options?: {
      precomputedKeys?: readonly BundleDeliveredKeyProjection[];
      /** `bundleDeliveredKeyValuesJson(precomputedKeys)`, cached by the caller beside its bundle. */
      precomputedKeyValuesJson?: string;
      onCommit?: (seq: number, now: number) => void;
    }
  ): Promise<number> {
    const store = kv ?? this.storage.kv;
    const isDefaultKv = store === this.storage.kv;
    let finalCheckpoint: number | undefined;
    let finalHasLiveSuffix: boolean | undefined;
    let insertedSeq = 0;
    try {
      const eventJson = await assertRelayableSerialized(stream, event, {
        prevalidated: isValidatedAuditEvent(event),
      });
      const projected = options?.precomputedKeys ?? projectBundleDeliveredKeys(event);
      insertedSeq = this.storage.transactionSync(() => {
        const now = Date.now();
        const checkpoint =
          isDefaultKv && this.#checkpoint !== undefined
            ? this.#checkpoint
            : (store.get<number>(BUNDLE_DELIVERED_KEY_CHECKPOINT) ?? 0);
        if (isDefaultKv) this.#checkpoint = checkpoint;
        const inserted = this.storage.sql
          .exec<{ seq: number }>(
            'INSERT INTO audit_event (event, created_at) VALUES (?, ?) RETURNING seq',
            eventJson,
            now
          )
          .toArray()[0];
        this.insertDeliveredKeys(inserted.seq, projected, options?.precomputedKeyValuesJson);
        finalCheckpoint = checkpoint;
        finalHasLiveSuffix = isDefaultKv ? this.#hasLiveSuffix : undefined;
        // `seq` is autoincrement, so `checkpoint === inserted.seq - 1` proves no unindexed row
        // exists below `inserted.seq` without an extra SQL read on the steady-state hot path.
        let contiguous = checkpoint === inserted.seq - 1;
        let previousSeq = inserted.seq - 1;
        if (!contiguous) {
          const previous = this.storage.sql
            .exec<{ seq: number }>(
              'SELECT seq FROM audit_event WHERE seq < ? ORDER BY seq DESC LIMIT 1',
              inserted.seq
            )
            .toArray()[0];
          previousSeq = previous?.seq ?? 0;
          contiguous = checkpoint === previousSeq;
        }
        if (contiguous) {
          store.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, inserted.seq);
          finalCheckpoint = inserted.seq;
          if (!(isDefaultKv && this.#hasLiveSuffix === false)) {
            store.delete(BUNDLE_DELIVERED_KEY_LIVE_SUFFIX);
          }
          finalHasLiveSuffix = false;
        } else {
          const suffix = readLiveIndexedSuffix(store);
          if (
            suffix !== undefined &&
            (suffix.end === inserted.seq - 1 || suffix.end === previousSeq)
          ) {
            store.put(BUNDLE_DELIVERED_KEY_LIVE_SUFFIX, { start: suffix.start, end: inserted.seq });
          } else {
            store.put(BUNDLE_DELIVERED_KEY_LIVE_SUFFIX, {
              start: inserted.seq,
              end: inserted.seq,
            });
          }
          finalHasLiveSuffix = true;
        }
        options?.onCommit?.(inserted.seq, now);
        return inserted.seq;
      });
    } catch (error) {
      this.#invalidateCaches();
      throw error;
    }
    this.#latestSeq = insertedSeq;
    this.#markValidated(insertedSeq);
    if (isDefaultKv) {
      if (finalCheckpoint !== undefined) this.#checkpoint = finalCheckpoint;
      if (finalHasLiveSuffix !== undefined) this.#hasLiveSuffix = finalHasLiveSuffix;
    }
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
    kv: DurableObjectStorage['kv'],
    maxRows = 500,
    maxKeys = Number.POSITIVE_INFINITY
  ): { done: boolean; checkpoint: number; indexedKeys: number } {
    if (!Number.isInteger(maxRows) || maxRows < 1) {
      throw new RangeError('backfillDeliveredKeys maxRows must be a positive integer');
    }
    if (maxKeys !== Number.POSITIVE_INFINITY && (!Number.isInteger(maxKeys) || maxKeys < 1)) {
      throw new RangeError('backfillDeliveredKeys maxKeys must be a positive integer');
    }
    const isDefaultKv = kv === this.storage.kv;
    let result: { done: boolean; checkpoint: number; indexedKeys: number };
    try {
      result = this.storage.transactionSync(() => {
        const rawCheckpoint =
          isDefaultKv && this.#checkpoint !== undefined
            ? this.#checkpoint
            : kv.get<number>(BUNDLE_DELIVERED_KEY_CHECKPOINT);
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
    if (isDefaultKv) {
      this.#checkpoint = result.checkpoint;
      this.#hasLiveSuffix = readLiveIndexedSuffix(kv) !== undefined;
    }
    return result;
  }

  private insertDeliveredKeys(
    seq: number,
    rows: readonly BundleDeliveredKeyProjection[],
    valuesJson?: string
  ): void {
    if (rows.length === 0) return;
    // A caller that already serialized this immutable projection (BundleDO caches it beside the
    // opened bundle) passes the same JSON `bundleDeliveredKeyValuesJson` builds here, so a repeat
    // delivery neither re-projects nor re-serializes it; the event, seq and transaction stay dynamic.
    const values = valuesJson ?? bundleDeliveredKeyValuesJson(rows);
    this.storage.sql.exec(
      `INSERT OR IGNORE INTO bundle_delivered_key (seq, key, own_folder)
       SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)`,
      seq,
      values
    );
  }

  /** Highest sequence this producer ever emitted (0 when it never has). */
  private producerHighSeq(): number {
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

  /** Sends every unrelayed row as batches of `stream`; throws when the queue refuses one. */
  async relay(stream: string): Promise<number> {
    try {
      return await relayAudit<string>({
        store: {
          nextRows: (afterSeq, limit) =>
            this.storage.sql
              .exec<{ seq: number; event: string }>(
                'SELECT seq, event FROM audit_event WHERE seq > ? ORDER BY seq ASC LIMIT ?',
                afterSeq,
                limit
              )
              .toArray(),
          watermark: () => this.watermark(),
          advanceWatermark: toSeq => this.#advanceWatermark(toSeq),
        },
        stream,
        encode: ({ stream: batchStream, fromSeq, toSeq, rows }) => {
          // Rows written before this isolate started may come from an older schema or build:
          // revalidate them against the current `AuditEventSchema` so an unrelayable row fails
          // closed with the watermark unchanged instead of quarantining a batch downstream.
          if (this.#validatedFromSeq === null || fromSeq < this.#validatedFromSeq) {
            for (const raw of rows) AuditEventSchema.parse(JSON.parse(raw));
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
    this.db
      .insert(auditWatermark)
      .values({ id: 1, relayedSeq: toSeq })
      .onConflictDoUpdate({ target: auditWatermark.id, set: { relayedSeq: toSeq } })
      .run();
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
    const watermark = this.watermark();
    const newest = this.db
      .select({ seq: auditEvent.seq })
      .from(auditEvent)
      .orderBy(desc(auditEvent.seq))
      .limit(1)
      .get();
    const producerHighSeq = Math.max(watermark, newest?.seq ?? 0);
    const rows = this.db
      .select({ seq: auditEvent.seq, event: auditEvent.event })
      .from(auditEvent)
      .where(or(gt(auditEvent.seq, watermark), gt(auditEvent.createdAt, sinceMs)))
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
    for (const row of rows) {
      if (row.seq > watermark) unrelayedCount += 1;
      if (row.event.type !== 'ai.kilo.sts.bundle.delivered') continue;
      try {
        const projected = projectBundleDeliveredKeys(row.event);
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
   * The indexed form of `deliveryTail`, with the same return shape. Ready only when the
   * checkpoint has caught up to `producerHighSeq` (every emitted row is indexed); until
   * then it delegates to the capped scan, so the delete gate fails closed exactly as
   * before while backfill runs. When ready, the matching range is read off the retained
   * rows' MIN/MAX sequence, hits are counted by joining the index (exact key, optional
   * own-folder), and `scannedAll` reuses the clock-regression semantics of `deliveryTail`:
   * a retained row inside the claimed range that the match condition skipped (past the
   * watermark edge by age, `seq <= watermark AND created_at <= sinceMs`) is a hole.
   */
  deliveryTailIndexed(
    kv: DurableObjectStorage['kv'],
    key: string,
    sinceMs: number,
    ownFolderOnly = false
  ): DeliveryTail {
    const watermark = this.watermark();
    const newest = this.db
      .select({ seq: auditEvent.seq })
      .from(auditEvent)
      .orderBy(desc(auditEvent.seq))
      .limit(1)
      .get();
    const producerHighSeq = Math.max(watermark, newest?.seq ?? 0);
    const checkpoint = kv.get<number>(BUNDLE_DELIVERED_KEY_CHECKPOINT) ?? 0;
    if (checkpoint !== producerHighSeq) {
      return this.deliveryTail(key, sinceMs, ownFolderOnly);
    }
    const range = this.db
      .select({
        minSeq: sql<number | null>`min(${auditEvent.seq})`,
        maxSeq: sql<number | null>`max(${auditEvent.seq})`,
      })
      .from(auditEvent)
      .where(or(gt(auditEvent.seq, watermark), gt(auditEvent.createdAt, sinceMs)))
      .get();
    if (range === undefined || range.minSeq === null || range.maxSeq === null) {
      return {
        deliveriesNamingKey: 0,
        unrelayedCount: this.unrelayedCount(),
        scannedAll: true,
        producerHighSeq,
        scannedFromSeq: watermark + 1,
        scannedMaxSeq: watermark,
      };
    }
    const scannedFromSeq = range.minSeq;
    const scannedMaxSeq = range.maxSeq;
    const conditions = [
      eq(bundleDeliveredKey.key, key),
      or(gt(auditEvent.seq, watermark), gt(auditEvent.createdAt, sinceMs)),
    ];
    if (ownFolderOnly) conditions.push(eq(bundleDeliveredKey.ownFolder, 1));
    const counted = this.db
      .select({ n: count() })
      .from(bundleDeliveredKey)
      .innerJoin(auditEvent, eq(bundleDeliveredKey.seq, auditEvent.seq))
      .where(and(...conditions))
      .get();
    const holeRow = this.db
      .select({ seq: auditEvent.seq })
      .from(auditEvent)
      .where(
        and(
          between(auditEvent.seq, scannedFromSeq, scannedMaxSeq),
          lte(auditEvent.seq, watermark),
          lte(auditEvent.createdAt, sinceMs)
        )
      )
      .limit(1)
      .get();
    return {
      deliveriesNamingKey: counted?.n ?? 0,
      unrelayedCount: this.unrelayedCount(),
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
   * unrelayed rows, else the next prune floored past `now` so an overdue prune cannot re-arm the
   * alarm for the instant that just passed. Null: the log has no work.
   */
  nextAlarmAt(now: number, relayFailed: boolean): number | null {
    if (this.hasUnrelayed()) return now + (relayFailed ? RELAY_RETRY_MS : RELAY_DELAY_MS);
    if (this.hasRows()) return Math.max(now + 1_000, this.nextPruneAt());
    return null;
  }

  /** When the next prune is due; a log that never pruned is due now. */
  nextPruneAt(): number {
    const row = this.db.select().from(auditPrune).where(eq(auditPrune.id, 1)).get();
    return row === undefined ? 0 : row.prunedAt + this.retention.pruneIntervalMs;
  }

  /**
   * Deletes relayed rows older than the retention, at most once per prune interval. Each
   * statement touches one bounded primary-key range from the oldest row, and rows only age in
   * sequence order, so the walk stops at the first range that still holds a young row. A prune
   * that reaches its batch bound leaves the interval unrecorded and runs again on the next alarm.
   * A row past the watermark (not yet relayed) is never deleted.
   */
  pruneIfDue(now: number): void {
    if (now < this.nextPruneAt()) return;
    const cutoff = now - this.retention.retentionMs;
    const watermark = this.watermark();
    for (let batch = 0; batch < PRUNE_MAX_BATCHES; batch += 1) {
      const oldest = this.db
        .select({ seq: auditEvent.seq, createdAt: auditEvent.createdAt })
        .from(auditEvent)
        .orderBy(asc(auditEvent.seq))
        .limit(1)
        .get();
      if (oldest === undefined || oldest.seq > watermark || oldest.createdAt >= cutoff) {
        this.recordPrune(now);
        return;
      }
      const upTo = Math.min(watermark, oldest.seq + PRUNE_BATCH_ROWS - 1);
      this.db
        .delete(auditEvent)
        .where(and(between(auditEvent.seq, oldest.seq, upTo), lt(auditEvent.createdAt, cutoff)))
        .run();
    }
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
        this.recordPrune(now);
        return { pruned: false, more: false };
      }
      // Bound eligible parents to a small primary-key range before joining child rows, so even
      // the widest (95-key) deliveries aggregate at most 200 parents instead of a 5,000-row
      // batch. Always include the oldest eligible parent (`rn = 1`) so a single parent above
      // `maxChildKeys` still makes forward progress.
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
        if (!more) this.recordPrune(now);
      });
      return { pruned: selected.length > 0, more };
    } catch (error) {
      this.#invalidateCaches();
      throw error;
    }
  }

  private recordPrune(now: number): void {
    this.db
      .insert(auditPrune)
      .values({ id: 1, prunedAt: now })
      .onConflictDoUpdate({ target: auditPrune.id, set: { prunedAt: now } })
      .run();
  }

  private watermark(): number {
    const relayed =
      this.db.select().from(auditWatermark).where(eq(auditWatermark.id, 1)).get()?.relayedSeq ?? 0;
    this.#relayedSeq = relayed;
    return relayed;
  }
}

/**
 * Brings the object's alarm forward to `at`, never past an already earlier one; null leaves it.
 * Every object schedules its audit work this way, so a due alarm always moves to the future.
 */
export async function scheduleAlarmAt(
  storage: DurableObjectStorage,
  at: number | null
): Promise<number> {
  if (at === null) return (await storage.getAlarm()) ?? 0;
  const current = await storage.getAlarm();
  if (current === null || current > at) {
    await storage.setAlarm(at);
    return at;
  }
  return current;
}
