import 'server-only';

import { USAGE_WRITER_TELEMETRY } from '@kilocode/app-shared/observability';
import { pool, taggedWriterPool } from '@kilocode/web-shared/lib/drizzle';
import {
  USAGE_CLASS_LIMIT_NON_LLM,
  type USAGE_WRITE_SOURCES,
  type UsageWriterAdmissionRejectionReason,
} from '@kilocode/usage-contracts';

type WriterPool = {
  options: { max: number };
  readonly totalCount: number;
  readonly idleCount: number;
  readonly waitingCount: number;
};

type QueueSource = typeof USAGE_WRITE_SOURCES.QUEUE;
type RejectionReason = UsageWriterAdmissionRejectionReason;
type Admission =
  | { admitted: false; reason: RejectionReason; classOnly?: true }
  | { admitted: true; release: () => void };
type PoolGauges = { total: number; idle: number; waiting: number };
type SlotWait = { slotWaitMs: number; waited: boolean };
type Waiter = {
  settle: (reason: RejectionReason | null, gauges: PoolGauges) => void;
};

const IMMEDIATE: SlotWait = { slotWaitMs: 0, waited: false };

/**
 * Per-runtime writer bound, not a reservation of connections or global DB capacity.
 *
 * The default is the shared LLM admission (`queueWriterAdmission`): a single ceiling of
 * `max(1, pool.max - 2)` active writes with a FIFO of at most `limit` waiters. The tagged
 * Enkrypt and Exa fallback writers keep their own admission (`taggedWriterAdmission`,
 * created with `dedicatedNonLlm`) that uses its whole pool as the ceiling, never queues at
 * the ceiling, and marks that pure ceiling rejection `classOnly` so the tagged routes emit
 * the `x-usage-class-limit: non_llm` header that the consumer retries without failing the
 * invocation. No shared write names a class: the non-LLM ceiling that once reserved two of
 * the eight shared slots moved entirely into the dedicated gate, so `writerClass` is a
 * property of the gate rather than of each call.
 */
export function createQueueWriterAdmission(
  writerPool: WriterPool,
  { dedicatedNonLlm = false }: { dedicatedNonLlm?: boolean } = {}
) {
  const poolMax = writerPool.options.max;
  const limit = dedicatedNonLlm ? poolMax : Math.max(1, poolMax - 2);
  const writerClass = dedicatedNonLlm
    ? USAGE_CLASS_LIMIT_NON_LLM
    : USAGE_WRITER_TELEMETRY.writerCaller.queue;
  let active = 0;
  // Released slots pass directly to the oldest waiter, so `active` stays at `limit`
  // while anyone waits and new callers cannot overtake the queue.
  const waiters: Waiter[] = [];

  const readGauges = (): PoolGauges => ({
    total: writerPool.totalCount,
    idle: writerPool.idleCount,
    waiting: writerPool.waitingCount,
  });
  const poolReason = (gauges: PoolGauges): RejectionReason | null =>
    gauges.waiting > 0 ? 'pool_waiting' : gauges.total - gauges.idle >= limit ? 'pool_busy' : null;

  function report(
    source: QueueSource,
    usageId: string,
    reason: RejectionReason | null,
    gauges: PoolGauges,
    wait: SlotWait | null
  ) {
    try {
      const sampleRate = reason === null ? 0.01 : 1;
      if (sampleRate === 1 || Math.random() < sampleRate) {
        console[reason === null ? 'info' : 'warn'](
          JSON.stringify({
            [USAGE_WRITER_TELEMETRY.fields.event]: USAGE_WRITER_TELEMETRY.events.admission,
            [USAGE_WRITER_TELEMETRY.fields.writerCaller]: source,
            [USAGE_WRITER_TELEMETRY.fields.writerClass]: writerClass,
            [USAGE_WRITER_TELEMETRY.fields.outcome]:
              reason === null
                ? USAGE_WRITER_TELEMETRY.outcomes.admitted
                : USAGE_WRITER_TELEMETRY.outcomes.rejected,
            reason,
            active,
            limit,
            // The tagged gate's whole pool is the non-LLM class, so its ceiling, active
            // count and non-LLM figures are the same numbers. The shared LLM gate has no
            // non-LLM class anymore and reports none.
            ...(dedicatedNonLlm ? { active_non_llm: active, non_llm_limit: limit } : {}),
            pool_max: poolMax,
            pool: gauges,
            [USAGE_WRITER_TELEMETRY.fields.sampleRate]: sampleRate,
            ...(wait ? { slot_wait_ms: wait.slotWaitMs } : {}),
            ...(wait?.waited && reason !== null ? { waited: true } : {}),
            ...(reason !== null ? { usage_id: usageId } : {}),
          })
        );
      }
    } catch (error) {
      console.error('[usage-writer-admission] admission diagnostic failed; the decision stands', {
        error_name: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  function heldSlot(): Admission {
    let released = false;
    return {
      admitted: true,
      release() {
        if (released) return;
        released = true;
        passOrFreeSlot();
      },
    };
  }

  function passOrFreeSlot() {
    for (let waiter = waiters.shift(); waiter; waiter = waiters.shift()) {
      const gauges = readGauges();
      const reason = poolReason(gauges);
      waiter.settle(reason, gauges);
      if (reason === null) return;
    }
    active--;
  }

  function decideNow(source: QueueSource, usageId: string, wait: SlotWait | null): Admission {
    const gauges = readGauges();
    const reason = active >= limit ? 'queue_limit' : poolReason(gauges);
    // Reserve synchronously: concurrent requests can all see an empty pool queue.
    if (reason === null) active++;
    report(source, usageId, reason, gauges, wait);
    if (reason === null) return heldSlot();
    // The dedicated tagged gate at its own ceiling with a consistent pool snapshot is
    // class-only pressure even when both its connections are checked out, so the tagged
    // routes mark it with the `x-usage-class-limit: non_llm` header. The shared LLM gate
    // never emits this mark.
    if (
      dedicatedNonLlm &&
      reason === 'queue_limit' &&
      Number.isSafeInteger(poolMax) &&
      Number.isSafeInteger(gauges.total) &&
      Number.isSafeInteger(gauges.idle) &&
      gauges.waiting === 0 &&
      gauges.idle >= 0 &&
      gauges.idle <= gauges.total &&
      gauges.total <= poolMax
    )
      return { admitted: false, reason, classOnly: true };
    return { admitted: false, reason };
  }

  return {
    tryAcquire(source: QueueSource, usageId: string): Admission {
      return decideNow(source, usageId, null);
    },

    /**
     * Waits up to `maxWaitMs` in a FIFO of at most `limit` callers when this runtime's
     * own slots are full; waiting pool clients still reject immediately. `pool_busy` is
     * deferred to grant time at the limit: this runtime's own active writers can occupy
     * the pool, so checked-out connections are not independent evidence of additional
     * pressure there. Both pool reasons are rechecked at grant. The dedicated tagged gate
     * never waits: an excess tagged call is rejected immediately at its ceiling, so it
     * cannot crowd LLM writes out of a shared FIFO.
     */
    acquire(
      source: QueueSource,
      usageId: string,
      { maxWaitMs, signal }: { maxWaitMs: number; signal?: AbortSignal }
    ): Promise<Admission> {
      if (active >= limit) {
        const gauges = readGauges();
        if (gauges.waiting > 0) {
          report(source, usageId, 'pool_waiting', gauges, IMMEDIATE);
          return Promise.resolve({ admitted: false, reason: 'pool_waiting' });
        }
      }
      const canWait =
        !dedicatedNonLlm &&
        active >= limit &&
        maxWaitMs > 0 &&
        waiters.length < limit &&
        !signal?.aborted;
      if (!canWait) return Promise.resolve(decideNow(source, usageId, IMMEDIATE));

      return new Promise(resolve => {
        const enqueuedAt = Date.now();
        const settle = (reason: RejectionReason | null, gauges: PoolGauges) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', leave);
          report(source, usageId, reason, gauges, {
            slotWaitMs: Date.now() - enqueuedAt,
            waited: true,
          });
          resolve(reason === null ? heldSlot() : { admitted: false, reason });
        };
        const waiter: Waiter = { settle };
        function leave() {
          const index = waiters.indexOf(waiter);
          if (index === -1) return;
          waiters.splice(index, 1);
          settle('queue_limit', readGauges());
        }
        const timer = setTimeout(leave, maxWaitMs);
        signal?.addEventListener('abort', leave, { once: true });
        waiters.push(waiter);
      });
    },
  };
}

export const queueWriterAdmission = createQueueWriterAdmission(pool);

let taggedAdmission: ReturnType<typeof createQueueWriterAdmission> | undefined;
export const taggedWriterAdmission = {
  acquire(...args: Parameters<ReturnType<typeof createQueueWriterAdmission>['acquire']>) {
    taggedAdmission ??= createQueueWriterAdmission(taggedWriterPool, { dedicatedNonLlm: true });
    return taggedAdmission.acquire(...args);
  },
};
