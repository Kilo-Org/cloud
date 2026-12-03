/**
 * Timing for the Session DO's one serialized operation chain.
 *
 * One slow call has two separate shapes, and this diagnostic keeps them apart:
 *
 * - a slow queue wait: the call waited behind earlier chain work (a victim), and
 * - a slow hold: the call occupied the chain and delayed everything behind it (a holder).
 *
 * Output is capped to one line per session per interval. Counts for the calls
 * that a cap suppresses move into the next emitted line, so throttling changes
 * when a count is reported, not whether it is reported. The emitted sample is
 * the worst call since the previous line (the latest on a tie), so it is always
 * a call over the threshold and never a fast call that only happened to be next.
 */
export const SESSION_CHAIN_SLOW_MS = 1_000;
export const SESSION_CHAIN_REPORT_INTERVAL_MS = 10_000;
export const SESSION_CHAIN_SLOW_MESSAGE = 'Session DO chain slow operation';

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
    windowStartedAt ??= at;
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
    if (queueWaitMs > thresholdMs) operationTotals.slowWaits += 1;
    if (taskMs > thresholdMs) operationTotals.slowHolds += 1;
    totals.set(operation, operationTotals);

    if (queueWaitMs <= thresholdMs && taskMs <= thresholdMs) return;
    if (
      worst === undefined ||
      Math.max(queueWaitMs, taskMs) >= Math.max(worst.queueWaitMs, worst.taskMs)
    ) {
      worst = { operation, queueWaitMs, taskMs };
    }
    if (lastEmitAt !== undefined && at - lastEmitAt < intervalMs) return;
    const report: SessionChainTimingReport = {
      ...worst,
      thresholdMs,
      windowMs: at - (windowStartedAt ?? at),
      operations: [...totals].map(([name, value]) => ({ operation: name, ...value })),
    };
    worst = undefined;
    totals.clear();
    lastEmitAt = at;
    windowStartedAt = at;
    try {
      options.emit(report);
    } catch {
      // A diagnostic must never change the operation's result.
    }
  }

  return { record };
}
