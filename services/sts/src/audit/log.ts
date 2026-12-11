import {
  assertRelayable,
  encodeAuditBatch,
  relayAudit,
  type AuditEvent,
  type AuditRelayStore,
} from '@kilocode/sts-contracts';
import { and, asc, between, count, desc, eq, gt, lt, or } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import {
  AUDIT_RETENTION_MS,
  PRUNE_INTERVAL_MS,
  RELAY_DELAY_MS,
  RELAY_RETRY_MS,
} from '../constants';
import { auditEvent, auditPrune, auditWatermark } from '../db/audit-tables';

/** Rows deleted per statement, and statements per prune, so one alarm stays short. */
const PRUNE_BATCH_ROWS = 5_000;
const PRUNE_MAX_BATCHES = 10;

/** How long relayed rows stay, and how often the log prunes them. */
export type AuditLogRetention = { retentionMs: number; pruneIntervalMs: number };

/**
 * One Durable Object's audit stream: rows appended in the call that performs the action, relayed
 * to the audit queue in order, and deleted a retention period (7 days unless the owner sets
 * another) after the queue accepted them.
 */
export class AuditLog {
  private readonly db: DrizzleSqliteDODatabase;

  constructor(
    storage: DurableObjectStorage,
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
  deliveryTail(
    key: string,
    sinceMs: number,
    ownFolderOnly = false
  ): {
    deliveriesNamingKey: number;
    unrelayed: number;
    scannedAll: boolean;
    /** Highest sequence this producer ever emitted (0 when it never has). */
    producerHighSeq: number;
    /** The contiguous scanned suffix: every retained row in [scannedFromSeq, scannedMaxSeq] was scanned. */
    scannedFromSeq: number;
    scannedMaxSeq: number;
  } {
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
    let unrelayed = 0;
    for (const row of rows) {
      if (row.seq > watermark) unrelayed += 1;
      if (row.event.type !== 'ai.kilo.sts.bundle.delivered') continue;
      const attributes = row.event.data.attributes;
      const secrets = attributes.secrets;
      const sources = attributes.sources;
      // `secrets` and `sources` are index-aligned (bundleDeliveredEvent): for an own-folder
      // target only a direct shared fallback (`source === 'shared'`, the resolver serving
      // `/shared/<key>` for a name this folder never held) is excluded. A `ref:/shared/...`
      // source is this folder's local alias row being read and counts, as do missing and
      // 'unknown' sources (fail closed). For a `/shared` target either array naming the
      // key counts, as before.
      const namesKey =
        Array.isArray(secrets) &&
        secrets.some((name, index) => {
          if (!String(name).startsWith(`${key}:`)) return false;
          if (!ownFolderOnly) return true;
          const source = Array.isArray(sources) ? sources[index] : undefined;
          return source !== 'shared';
        });
      const referencesShared =
        !ownFolderOnly &&
        Array.isArray(sources) &&
        sources.some(source => source === `ref:/shared/${key}`);
      if (namesKey || referencesShared) deliveriesNamingKey += 1;
    }
    return {
      deliveriesNamingKey,
      unrelayed,
      scannedAll: rows.length <= 5_000 && contiguous,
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
