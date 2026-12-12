import {
  AuditEventSchema,
  encodeAuditBatch,
  isInternalReadProxyAuditEvent,
  relayAudit,
  type AuditEvent,
  type AuditRelayStore,
} from '@kilocode/sts-contracts';
import { and, asc, eq, gt, inArray, lt, lte } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { auditEvent, auditPrune, auditWatermark } from './audit/sqlite-schema';

export const AUDIT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const AUDIT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
export const AUDIT_RELAY_DELAY_MS = 2_000;
export const AUDIT_RELAY_RETRY_MS = 30_000;

const PRUNE_BATCH_ROWS = 5_000;
const PRUNE_MAX_BATCHES = 10;
const MAX_SYNC_EVENT_BYTES = 50_000;
// A JS string of < 12,500 UTF-16 code units encodes to at most 37,500 UTF-8 bytes (< 50,000).
const FAST_SAFE_JSON_CHARS = 12_500;
const ENCODER = new TextEncoder();

export class AuditOutbox {
  readonly #storage: DurableObjectStorage;
  readonly #db: DrizzleSqliteDODatabase;
  readonly #queue: Queue;
  #scheduledAlarmAt: number | null = null;
  #alarmChain: Promise<void> = Promise.resolve();

  constructor(storage: DurableObjectStorage, queue: Queue) {
    this.#storage = storage;
    this.#db = drizzle(storage);
    this.#queue = queue;
  }

  /** Clears the in-memory alarm watermark when `alarm()` fires so the next schedule re-arms. */
  clearScheduledAlarm(): void {
    this.#scheduledAlarmAt = null;
  }

  /**
   * Arms an alarm at or before `atMs`, serialized behind `#alarmChain` so concurrent callers
   * never interleave `getAlarm()`/`setAlarm()` and overwrite an earlier alarm with a later one.
   * Skips `storage.getAlarm()` when this isolate already holds a live alarm watermark `<= atMs`.
   */
  async scheduleAlarm(atMs: number, nowMs = Date.now()): Promise<void> {
    const run = async (): Promise<void> => {
      const effectiveNow = Math.max(nowMs, Date.now());
      if (
        this.#scheduledAlarmAt !== null &&
        this.#scheduledAlarmAt > effectiveNow &&
        this.#scheduledAlarmAt <= atMs
      ) {
        return;
      }
      const existing = await this.#storage.getAlarm();
      if (existing === null || atMs < existing) {
        await this.#storage.setAlarm(atMs);
        this.#scheduledAlarmAt = atMs;
      } else {
        this.#scheduledAlarmAt = existing;
      }
    };
    const next = this.#alarmChain.then(run, run);
    this.#alarmChain = next.catch(() => undefined);
    await next;
  }

  /**
   * Synchronously validates and inserts a small (<50 KB) audit event, either standalone or
   * inside an active `transactionSync` so state mutations and their audit records commit
   * atomically. Throws on an invalid or oversized event.
   */
  appendSync(event: AuditEvent): void {
    if (!AuditEventSchema.safeParse(event).success || !isInternalReadProxyAuditEvent(event)) {
      throw new Error('audit event failed internal-read-proxy stream schema validation');
    }
    const json = JSON.stringify(event);
    if (
      json.length >= FAST_SAFE_JSON_CHARS &&
      ENCODER.encode(json).byteLength >= MAX_SYNC_EVENT_BYTES
    ) {
      throw new Error('audit event exceeds synchronous append size bound');
    }
    this.#db.insert(auditEvent).values({ event, createdAt: Date.now() }).run();
  }
  async relay(stream: string): Promise<number> {
    return await relayAudit({
      store: this.#store(),
      stream,
      encode: ({ stream: batchStream, fromSeq, toSeq, rows }) =>
        encodeAuditBatch({ schemaVersion: 1, stream: batchStream, fromSeq, toSeq, events: rows }),
      send: async bytes => {
        await this.#queue.send(bytes, { contentType: 'bytes' });
      },
    });
  }

  hasPending(): boolean {
    const wm = this.#watermark();
    const row = this.#db
      .select({ seq: auditEvent.seq })
      .from(auditEvent)
      .where(gt(auditEvent.seq, wm))
      .limit(1)
      .get();
    return row !== undefined;
  }

  hasAnyRows(): boolean {
    const row = this.#db.select({ seq: auditEvent.seq }).from(auditEvent).limit(1).get();
    return row !== undefined;
  }

  pruneIfDue(nowMs: number): { due: boolean; moreToPruneNow: boolean } {
    const last = this.#db
      .select({ prunedAt: auditPrune.prunedAt })
      .from(auditPrune)
      .where(eq(auditPrune.id, 1))
      .get();
    if (last !== undefined && nowMs - last.prunedAt < AUDIT_PRUNE_INTERVAL_MS) {
      return { due: false, moreToPruneNow: false };
    }
    const wm = this.#watermark();
    const cutoff = nowMs - AUDIT_RETENTION_MS;
    // O(1) primary-key short-circuit: `seq` increases monotonically with `created_at`, so when the
    // oldest row is still within retention or unrelayed, no scan is needed.
    const oldest = this.#db
      .select({ seq: auditEvent.seq, createdAt: auditEvent.createdAt })
      .from(auditEvent)
      .orderBy(asc(auditEvent.seq))
      .limit(1)
      .get();
    let hitBatchCap = false;
    if (oldest !== undefined && oldest.seq <= wm && oldest.createdAt < cutoff) {
      for (let i = 0; i < PRUNE_MAX_BATCHES; i += 1) {
        const batchSubquery = this.#db
          .select({ seq: auditEvent.seq })
          .from(auditEvent)
          .where(and(lte(auditEvent.seq, wm), lt(auditEvent.createdAt, cutoff)))
          .orderBy(asc(auditEvent.seq))
          .limit(PRUNE_BATCH_ROWS);
        const deleted = this.#db
          .delete(auditEvent)
          .where(inArray(auditEvent.seq, batchSubquery))
          .returning({ seq: auditEvent.seq })
          .all().length;
        if (deleted < PRUNE_BATCH_ROWS) break;
        if (i === PRUNE_MAX_BATCHES - 1) hitBatchCap = true;
      }
    }
    if (!hitBatchCap) {
      this.#db
        .insert(auditPrune)
        .values({ id: 1, prunedAt: nowMs })
        .onConflictDoUpdate({ target: auditPrune.id, set: { prunedAt: nowMs } })
        .run();
    }
    return { due: true, moreToPruneNow: hitBatchCap };
  }

  #watermark(): number {
    return (
      this.#db
        .select({ relayedSeq: auditWatermark.relayedSeq })
        .from(auditWatermark)
        .where(eq(auditWatermark.id, 1))
        .get()?.relayedSeq ?? 0
    );
  }

  #store(): AuditRelayStore {
    return {
      watermark: () => this.#watermark(),
      advanceWatermark: toSeq => {
        this.#db
          .insert(auditWatermark)
          .values({ id: 1, relayedSeq: toSeq })
          .onConflictDoUpdate({ target: auditWatermark.id, set: { relayedSeq: toSeq } })
          .run();
      },
      nextRows: (afterSeq, limit) =>
        this.#db
          .select({ seq: auditEvent.seq, event: auditEvent.event })
          .from(auditEvent)
          .where(gt(auditEvent.seq, afterSeq))
          .orderBy(asc(auditEvent.seq))
          .limit(limit)
          .all(),
    };
  }
}
