import {
  AuditEventSchema,
  encodePrevalidatedAuditBatchJson,
  isInternalReadProxyAuditEvent,
  relayAudit,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import {
  advanceAuditWatermark,
  assertSyncAuditEventFits,
  insertAuditEvent,
  pruneAuditEventsIfDue,
  readAuditWatermark,
  readOldestAuditEvent,
  selectAuditEventRelayRows,
  selectLatestAuditSeq,
  shouldReplaceAlarm,
} from '@kilocode/worker-utils';

export const AUDIT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const AUDIT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
export const AUDIT_RELAY_DELAY_MS = 2_000;
export const AUDIT_RELAY_RETRY_MS = 30_000;

export class AuditOutbox {
  readonly #storage: DurableObjectStorage;
  readonly #queue: Queue;
  #validatedFromSeq: number | null = null;
  #latestSeq: number | null = null;
  #relayedSeq: number | null = null;
  #scheduledAlarmAt: number | null = null;
  #alarmChain: Promise<void> = Promise.resolve();

  constructor(storage: DurableObjectStorage, queue: Queue) {
    this.#storage = storage;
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
      if (shouldReplaceAlarm(existing, atMs, effectiveNow)) {
        await this.#storage.setAlarm(atMs);
        this.#scheduledAlarmAt = atMs > effectiveNow ? atMs : null;
      } else {
        this.#scheduledAlarmAt = existing !== null && existing > effectiveNow ? existing : null;
      }
    };
    const next = this.#alarmChain.then(run, run);
    this.#alarmChain = next.catch(() => {
      this.#scheduledAlarmAt = null;
      this.invalidateCaches();
    });
    await next;
  }

  /**
   * Synchronously validates and inserts a small (<50 KB) audit event, either standalone or
   * inside an active `transactionSync` so state mutations and their audit records commit
   * atomically. Throws on an invalid or oversized event.
   */
  appendSync(event: AuditEvent): void {
    try {
      const validated = this.#validateEvent(event);
      const json = JSON.stringify(validated);
      assertSyncAuditEventFits(json);
      const seq = insertAuditEvent(this.#storage, json);
      this.#validatedFromSeq ??= seq;
      this.#latestSeq = seq;
    } catch (error) {
      this.invalidateCaches();
      throw error;
    }
  }

  /** Forgets cached storage state after a failed operation or enclosing transaction rollback. */
  invalidateCaches(): void {
    this.#validatedFromSeq = null;
    this.#latestSeq = null;
    this.#relayedSeq = null;
  }

  #validateEvent(event: unknown): AuditEvent {
    const parsed = AuditEventSchema.safeParse(event);
    if (!parsed.success || !isInternalReadProxyAuditEvent(parsed.data)) {
      throw new Error('audit event failed internal-read-proxy stream schema validation');
    }
    return parsed.data;
  }

  async relay(stream: string): Promise<number> {
    try {
      return await relayAudit<string>({
        store: {
          nextRows: (afterSeq, limit) => selectAuditEventRelayRows(this.#storage, afterSeq, limit),
          watermark: () => this.#watermark(),
          advanceWatermark: toSeq => {
            advanceAuditWatermark(this.#storage, toSeq);
            this.#relayedSeq = toSeq;
          },
        },
        stream,
        encode: ({ stream: batchStream, fromSeq, toSeq, rows }) => {
          // A prior isolate can have written rows under an older schema.
          const validatedFromSeq = this.#validatedFromSeq;
          for (let i = 0; i < rows.length; i += 1) {
            if (validatedFromSeq !== null && fromSeq + i >= validatedFromSeq) break;
            AuditEventSchema.parse(JSON.parse(rows[i]));
          }
          return encodePrevalidatedAuditBatchJson({
            stream: batchStream,
            fromSeq,
            toSeq,
            rawEventJsons: rows,
          });
        },
        send: async bytes => {
          await this.#queue.send(bytes, { contentType: 'bytes' });
        },
      });
    } catch (error) {
      this.invalidateCaches();
      throw error;
    }
  }

  hasPending(): boolean {
    this.#latestSeq ??= selectLatestAuditSeq(this.#storage) ?? 0;
    return this.#latestSeq > this.#watermark();
  }

  oldestCreatedAt(): number | null {
    return readOldestAuditEvent(this.#storage)?.created_at ?? null;
  }

  pruneIfDue(nowMs: number): { due: boolean; moreToPruneNow: boolean } {
    try {
      const result = pruneAuditEventsIfDue(this.#storage, nowMs, {
        retentionMs: AUDIT_RETENTION_MS,
        pruneIntervalMs: AUDIT_PRUNE_INTERVAL_MS,
      });
      return { due: result.due, moreToPruneNow: result.moreToPruneNow };
    } catch (error) {
      this.invalidateCaches();
      throw error;
    }
  }

  #watermark(): number {
    return (this.#relayedSeq ??= readAuditWatermark(this.#storage));
  }
}
