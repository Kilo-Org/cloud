import {
  AuditEventSchema,
  encodeAuditBatch,
  isInternalReadProxyAuditEvent,
  relayAudit,
  type AuditEvent,
  type AuditRelayStore,
} from '@kilocode/sts-contracts';
import { and, asc, eq, gt, lt } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { auditEvent, auditPrune, auditWatermark } from './audit/sqlite-schema';

export const AUDIT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const AUDIT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
export const AUDIT_RELAY_DELAY_MS = 2_000;
export const AUDIT_RELAY_RETRY_MS = 30_000;

const PRUNE_BATCH_ROWS = 5_000;
const PRUNE_MAX_BATCHES = 10;

export async function scheduleAlarmAt(storage: DurableObjectStorage, atMs: number): Promise<void> {
  const existing = await storage.getAlarm();
  if (existing === null || atMs < existing) {
    await storage.setAlarm(atMs);
  }
}

export class AuditOutbox {
  readonly #db: DrizzleSqliteDODatabase;
  readonly #queue: Queue;

  constructor(storage: DurableObjectStorage, queue: Queue) {
    this.#db = drizzle(storage);
    this.#queue = queue;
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
    if (new TextEncoder().encode(JSON.stringify(event)).byteLength >= 50_000) {
      throw new Error('audit event exceeds synchronous append size bound');
    }
    this.#db.insert(auditEvent).values({ event, createdAt: Date.now() }).run();
  }
  async relay(stream: string): Promise<number> {
    return await relayAudit({
      store: this.#store(),
      stream,
      send: async batch => {
        await this.#queue.send(await encodeAuditBatch(batch), { contentType: 'bytes' });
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
    let hitBatchCap = false;
    for (let i = 0; i < PRUNE_MAX_BATCHES; i += 1) {
      const candidates = this.#db
        .select({ seq: auditEvent.seq })
        .from(auditEvent)
        .where(and(lt(auditEvent.seq, wm + 1), lt(auditEvent.createdAt, cutoff)))
        .orderBy(asc(auditEvent.seq))
        .limit(PRUNE_BATCH_ROWS)
        .all();
      if (candidates.length === 0) break;
      const maxSeq = candidates[candidates.length - 1].seq;
      this.#db
        .delete(auditEvent)
        .where(and(lt(auditEvent.seq, maxSeq + 1), lt(auditEvent.createdAt, cutoff)))
        .run();
      if (candidates.length < PRUNE_BATCH_ROWS) break;
      if (i === PRUNE_MAX_BATCHES - 1) hitBatchCap = true;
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
