import {
  assertRelayable,
  encodeAuditBatch,
  relayAudit,
  type AuditEvent,
  type AuditRelayStore,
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
/** Index rows per INSERT, comfortably inside SQLite's bind-parameter limit. */
const DELIVERED_KEY_INSERT_CHUNK = 25;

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
 * Projects one event onto the delivered-key index. A `secrets[i]` entry (`<key>:<version>`)
 * contributes its key with `ownFolder: 0` only for a direct shared fallback
 * (`sources[i] === 'shared'`); missing, short or `'unknown'` provenance counts as own-folder
 * (fail closed, exactly like `deliveryTail`). Each `ref:/shared/<key>` source independently
 * contributes that key with `ownFolder: 0`. Duplicate keys merge with logical OR, so one
 * event contributes at most one row per key. Non-delivery events project to nothing.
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
    add(entry.slice(0, separator), sources[index] === 'shared' ? 0 : 1);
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

/**
 * One Durable Object's audit stream: rows appended in the call that performs the action, relayed
 * to the audit queue in order, and deleted a retention period (7 days unless the owner sets
 * another) after the queue accepted them.
 */
export class AuditLog {
  private readonly db: DrizzleSqliteDODatabase;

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

  /** Appends one event to `stream`, or throws; the caller's action fails with it (design 8.1). */
  async append(stream: string, event: AuditEvent): Promise<void> {
    await assertRelayable(stream, event);
    this.insert(event);
  }

  /** Prepares audit inserts for the caller to commit with its state in a synchronous transaction. */
  async prepareAppend(stream: string, events: readonly AuditEvent[]): Promise<() => void> {
    await Promise.all(events.map(event => assertRelayable(stream, event)));
    return () => {
      for (const event of events) this.insert(event);
    };
  }

  private insert(event: AuditEvent): void {
    this.db.insert(auditEvent).values({ event, createdAt: Date.now() }).run();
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
    kv?: DurableObjectStorage['kv']
  ): Promise<number> {
    await assertRelayable(stream, event);
    const projected = projectBundleDeliveredKeys(event);
    const store = kv ?? this.storage.kv;
    return this.storage.transactionSync(() => {
      const checkpoint = store.get<number>(BUNDLE_DELIVERED_KEY_CHECKPOINT) ?? 0;
      const previous = this.db
        .select({ seq: auditEvent.seq })
        .from(auditEvent)
        .orderBy(desc(auditEvent.seq))
        .limit(1)
        .get();
      const inserted = this.db
        .insert(auditEvent)
        .values({ event, createdAt: Date.now() })
        .returning({ seq: auditEvent.seq })
        .get();
      this.insertDeliveredKeys(inserted.seq, projected);
      const previousSeq = previous?.seq ?? 0;
      if (checkpoint === inserted.seq - 1 || checkpoint === previousSeq) {
        store.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, inserted.seq);
        store.delete(BUNDLE_DELIVERED_KEY_LIVE_SUFFIX);
      } else {
        const suffix = readLiveIndexedSuffix(store);
        if (
          suffix !== undefined &&
          (suffix.end === inserted.seq - 1 || suffix.end === previousSeq)
        ) {
          store.put(BUNDLE_DELIVERED_KEY_LIVE_SUFFIX, { start: suffix.start, end: inserted.seq });
        } else {
          // No prior suffix, or an unindexed writer appended after `suffix.end`: only the new
          // contiguous range starting at `inserted.seq` is proven indexed.
          store.put(BUNDLE_DELIVERED_KEY_LIVE_SUFFIX, { start: inserted.seq, end: inserted.seq });
        }
      }
      return inserted.seq;
    });
  }

  /**
   * One bounded backfill slice: indexes up to `maxRows` audit rows past the checkpoint
   * in a single transaction and advances the checkpoint to the last scanned sequence.
   * A short slice scanned to the end of the retained log, so the checkpoint jumps to
   * `producerHighSeq` over any pruned gaps and the slice reports `done`. `rowsRead` and
   * `indexedKeys` report the work the slice did, for the stage diagnostic. A malformed
   * delivery row throws: the whole slice rolls back, the checkpoint stays behind, and
   * `deliveryTailIndexed` keeps falling back to the capped scan (fail closed).
   */
  backfillDeliveredKeys(
    kv: DurableObjectStorage['kv'],
    maxRows = 500,
    maxKeys = Number.POSITIVE_INFINITY
  ): { done: boolean; checkpoint: number; indexedKeys: number; rowsRead: number } {
    if (!Number.isInteger(maxRows) || maxRows < 1) {
      throw new RangeError('backfillDeliveredKeys maxRows must be a positive integer');
    }
    if (maxKeys !== Number.POSITIVE_INFINITY && (!Number.isInteger(maxKeys) || maxKeys < 1)) {
      throw new RangeError('backfillDeliveredKeys maxKeys must be a positive integer');
    }
    return this.storage.transactionSync(() => {
      let checkpoint = kv.get<number>(BUNDLE_DELIVERED_KEY_CHECKPOINT) ?? 0;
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
          return { done: false, checkpoint: scanned, indexedKeys, rowsRead: fetchedRows };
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
            kv.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, high);
            return { done: true, checkpoint: high, indexedKeys, rowsRead: fetchedRows };
          }
          // An unindexed rollback writer appended past `suffix.end`: advance through the
          // proven suffix and let the next bounded slice index `(suffix.end, high]`.
          kv.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, suffix.end);
          return { done: false, checkpoint: suffix.end, indexedKeys, rowsRead: fetchedRows };
        }
        const high = this.producerHighSeq();
        kv.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, high);
        return { done: true, checkpoint: high, indexedKeys, rowsRead: fetchedRows };
      }
      kv.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, scanned);
      return { done: false, checkpoint: scanned, indexedKeys, rowsRead: fetchedRows };
    });
  }

  private insertDeliveredKeys(seq: number, rows: readonly BundleDeliveredKeyProjection[]): void {
    for (let at = 0; at < rows.length; at += DELIVERED_KEY_INSERT_CHUNK) {
      const chunk = rows.slice(at, at + DELIVERED_KEY_INSERT_CHUNK);
      this.db
        .insert(bundleDeliveredKey)
        .values(chunk.map(row => ({ seq, key: row.key, ownFolder: row.ownFolder })))
        .onConflictDoNothing()
        .run();
    }
  }

  /** Highest sequence this producer ever emitted (0 when it never has). */
  private producerHighSeq(): number {
    const newest = this.db
      .select({ seq: auditEvent.seq })
      .from(auditEvent)
      .orderBy(desc(auditEvent.seq))
      .limit(1)
      .get();
    return Math.max(this.watermark(), newest?.seq ?? 0);
  }

  /**
   * The audit rows waiting past the relay watermark, in O(1): `pruneIfDue` never deletes rows past
   * the watermark and `seq` is an autoincrement primary key, so the backlog equals `latestSeq - watermark`
   * (two single-row index reads instead of a range scan).
   */
  unrelayedCount(): number {
    const latest = this.db
      .select({ seq: auditEvent.seq })
      .from(auditEvent)
      .orderBy(desc(auditEvent.seq))
      .limit(1)
      .get();
    if (latest === undefined) return 0;
    return Math.max(0, latest.seq - this.watermark());
  }

  /** Sends every unrelayed row as batches of `stream`; throws when the queue refuses one. */
  async relay(stream: string): Promise<number> {
    return await relayAudit({
      store: this.store(),
      stream,
      send: async batch => {
        await this.queue.send(await encodeAuditBatch(batch), { contentType: 'bytes' });
      },
    });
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
    const producerHighSeq = this.producerHighSeq();
    const checkpoint = kv.get<number>(BUNDLE_DELIVERED_KEY_CHECKPOINT) ?? 0;
    if (checkpoint !== producerHighSeq) {
      return this.deliveryTail(key, sinceMs, ownFolderOnly);
    }
    const watermark = this.watermark();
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

  private recordPrune(now: number): void {
    this.db
      .insert(auditPrune)
      .values({ id: 1, prunedAt: now })
      .onConflictDoUpdate({ target: auditPrune.id, set: { prunedAt: now } })
      .run();
  }

  private watermark(): number {
    return (
      this.db.select().from(auditWatermark).where(eq(auditWatermark.id, 1)).get()?.relayedSeq ?? 0
    );
  }

  private store(): AuditRelayStore {
    return {
      nextRows: (afterSeq, limit) =>
        this.db
          .select({ seq: auditEvent.seq, event: auditEvent.event })
          .from(auditEvent)
          .where(gt(auditEvent.seq, afterSeq))
          .orderBy(asc(auditEvent.seq))
          .limit(limit)
          .all(),
      watermark: () => this.watermark(),
      advanceWatermark: toSeq => {
        this.db
          .insert(auditWatermark)
          .values({ id: 1, relayedSeq: toSeq })
          .onConflictDoUpdate({ target: auditWatermark.id, set: { relayedSeq: toSeq } })
          .run();
      },
    };
  }
}

/**
 * Brings the object's alarm forward to `at`, never past an already earlier one; null leaves it.
 * Every object schedules its audit work this way, so a due alarm always moves to the future.
 */
export async function scheduleAlarmAt(
  storage: DurableObjectStorage,
  at: number | null
): Promise<void> {
  if (at === null) return;
  const current = await storage.getAlarm();
  if (current === null || current > at) await storage.setAlarm(at);
}
