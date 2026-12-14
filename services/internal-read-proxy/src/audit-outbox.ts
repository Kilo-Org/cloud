import {
  AuditEventSchema,
  encodePrevalidatedAuditBatchJson,
  isInternalReadProxyAuditEvent,
  relayAudit,
  type AuditEvent,
} from '@kilocode/sts-contracts';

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
      if (existing === null || atMs < existing) {
        await this.#storage.setAlarm(atMs);
        this.#scheduledAlarmAt = atMs;
      } else {
        this.#scheduledAlarmAt = existing;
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
      if (
        json.length >= FAST_SAFE_JSON_CHARS &&
        ENCODER.encode(json).byteLength >= MAX_SYNC_EVENT_BYTES
      ) {
        throw new Error('audit event exceeds synchronous append size bound');
      }
      const { seq } = this.#storage.sql
        .exec<{ seq: number }>(
          'INSERT INTO audit_event (event, created_at) VALUES (?, ?) RETURNING seq',
          json,
          Date.now()
        )
        .one();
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
          nextRows: (afterSeq, limit) =>
            this.#storage.sql
              .exec<{ seq: number; event: string }>(
                'SELECT seq, event FROM audit_event WHERE seq > ? ORDER BY seq ASC LIMIT ?',
                afterSeq,
                limit
              )
              .toArray(),
          watermark: () => this.#watermark(),
          advanceWatermark: toSeq => {
            this.#storage.sql.exec(
              `INSERT INTO audit_watermark (id, relayed_seq) VALUES (1, ?)
               ON CONFLICT (id) DO UPDATE SET relayed_seq = excluded.relayed_seq`,
              toSeq
            );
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
    this.#latestSeq ??=
      this.#storage.sql
        .exec<{ seq: number }>('SELECT seq FROM audit_event ORDER BY seq DESC LIMIT 1')
        .next().value?.seq ?? 0;
    return this.#latestSeq > this.#watermark();
  }

  #oldestRow(): { seq: number; created_at: number } | undefined {
    return this.#storage.sql
      .exec<{ seq: number; created_at: number }>(
        'SELECT seq, created_at FROM audit_event ORDER BY seq ASC LIMIT 1'
      )
      .next().value;
  }

  oldestCreatedAt(): number | null {
    return this.#oldestRow()?.created_at ?? null;
  }

  pruneIfDue(nowMs: number): { due: boolean; moreToPruneNow: boolean } {
    try {
      const last = this.#storage.sql
        .exec<{ pruned_at: number }>('SELECT pruned_at FROM audit_prune WHERE id = 1')
        .next().value;
      if (last !== undefined && nowMs - last.pruned_at < AUDIT_PRUNE_INTERVAL_MS) {
        return { due: false, moreToPruneNow: false };
      }
      const wm = this.#watermark();
      const cutoff = nowMs - AUDIT_RETENTION_MS;
      // The oldest row short-circuits the delete when nothing has expired or been relayed.
      const oldest = this.#oldestRow();
      if (oldest !== undefined && oldest.seq <= wm && oldest.created_at <= cutoff) {
        for (let i = 0; i < PRUNE_MAX_BATCHES; i += 1) {
          const deleted = this.#storage.sql
            .exec<{ seq: number }>(
              `DELETE FROM audit_event WHERE seq IN (
                 SELECT seq FROM audit_event WHERE seq <= ? AND created_at <= ?
                 ORDER BY seq ASC LIMIT ?
               ) RETURNING seq`,
              wm,
              cutoff,
              PRUNE_BATCH_ROWS
            )
            .toArray().length;
          if (deleted < PRUNE_BATCH_ROWS) break;
          if (i === PRUNE_MAX_BATCHES - 1) return { due: true, moreToPruneNow: true };
        }
      }
      this.#storage.sql.exec(
        `INSERT INTO audit_prune (id, pruned_at) VALUES (1, ?)
         ON CONFLICT (id) DO UPDATE SET pruned_at = excluded.pruned_at`,
        nowMs
      );
      return { due: true, moreToPruneNow: false };
    } catch (error) {
      this.invalidateCaches();
      throw error;
    }
  }

  #watermark(): number {
    return (this.#relayedSeq ??=
      this.#storage.sql
        .exec<{ relayed_seq: number }>('SELECT relayed_seq FROM audit_watermark WHERE id = 1')
        .next().value?.relayed_seq ?? 0);
  }
}
