/**
 * Timing for the Session DO's one serialized operation chain.
 *
 * One slow call has two separate shapes, and this diagnostic keeps them apart:
 *
 * - a slow queue wait: the call waited behind earlier chain work (a victim), and
 * - a slow hold: the call occupied the chain and delayed everything behind it (a holder).
 *
 * Output is capped to one line per session per interval. Counts for the calls
 * that a cap suppresses move into the next recorded call the cap permits, so
 * throttling changes when a count is reported, not whether it is reported. A
 * fast call flushes them: the line then reports the worst slow call since the
 * previous line (the latest on a tie), never the fast call that flushed it.
 */
export const SESSION_CHAIN_SLOW_MS = 1_000;
export const SESSION_CHAIN_REPORT_INTERVAL_MS = 10_000;
export const SESSION_CHAIN_SLOW_MESSAGE = 'Session DO chain slow operation';
export const SESSION_CHAIN_EMIT_FAILED_MESSAGE = 'Session DO chain timing emit failed';

export type SessionChainOperationTotals = {
  operation: string;
  /** Calls recorded in the window, slow or not. */
  count: number;
  /** Calls that waited over the threshold behind earlier chain work (victims). */
  slowWaits: number;
  /** Calls that held the chain over the threshold (holders). */
  slowHolds: number;
  maxQueueWaitMs: number;
  maxTaskMs: number;
};

export type SessionChainTimingReport = {
  /** The worst call since the previous line; its own measured values follow. */
  operation: string;
  queueWaitMs: number;
  taskMs: number;
  thresholdMs: number;
  /** Time since the previous emitted line. */
  windowMs: number;
  operations: SessionChainOperationTotals[];
};

export type SessionChainTiming = {
  record: (operation: string, queueWaitMs: number, taskMs: number) => void;
};

export function createSessionChainTiming(options: {
  emit: (report: SessionChainTimingReport) => void;
  /** Best effort, isolated report that `emit` threw. */
  emitFailure?: (error: unknown) => void;
  thresholdMs?: number;
  intervalMs?: number;
  now?: () => number;
}): SessionChainTiming {
  const thresholdMs = options.thresholdMs ?? SESSION_CHAIN_SLOW_MS;
  const intervalMs = options.intervalMs ?? SESSION_CHAIN_REPORT_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const totals = new Map<string, Omit<SessionChainOperationTotals, 'operation'>>();
  let windowStartedAt: number | undefined;
  let lastEmitAt: number | undefined;
  let worst: { operation: string; queueWaitMs: number; taskMs: number } | undefined;

  function record(operation: string, queueWaitMs: number, taskMs: number): void {
    const at = now();
    // The first window starts when its first call joined the chain, so a slow
    // first call reports a window that covers its own measured work.
    windowStartedAt ??= Math.min(at, at - queueWaitMs - taskMs);
    const operationTotals = totals.get(operation) ?? {
      count: 0,
      slowWaits: 0,
      slowHolds: 0,
      maxQueueWaitMs: 0,
      maxTaskMs: 0,
    };
    operationTotals.count += 1;
    operationTotals.maxQueueWaitMs = Math.max(operationTotals.maxQueueWaitMs, queueWaitMs);
    operationTotals.maxTaskMs = Math.max(operationTotals.maxTaskMs, taskMs);
    const slowWait = queueWaitMs > thresholdMs;
    const slowHold = taskMs > thresholdMs;
    if (slowWait) operationTotals.slowWaits += 1;
    if (slowHold) operationTotals.slowHolds += 1;
    totals.set(operation, operationTotals);

    // A pending slow call is reported by the next call the cap permits, slow or
    // fast, so a throttled count is not lost when no later slow call occurs.
    if (
      (slowWait || slowHold) &&
      (worst === undefined ||
        Math.max(queueWaitMs, taskMs) >= Math.max(worst.queueWaitMs, worst.taskMs))
    ) {
      worst = { operation, queueWaitMs, taskMs };
    }
    if (worst === undefined) return;
    if (lastEmitAt !== undefined && at - lastEmitAt < intervalMs) return;
    const report: SessionChainTimingReport = {
      ...worst,
      thresholdMs,
      windowMs: at - (windowStartedAt ?? at),
      operations: [...totals].map(([name, value]) => ({ operation: name, ...value })),
    };
    // The attempt takes the window even if it fails, so the cap still holds.
    lastEmitAt = at;
    try {
      options.emit(report);
    } catch (error) {
      // Keep `worst` and `totals`: the next permitted line reports them.
      try {
        options.emitFailure?.(error);
      } catch {
        // The failure report is best effort too.
      }
      return;
    }
    worst = undefined;
    totals.clear();
    windowStartedAt = at;
  }

  return { record };
}
