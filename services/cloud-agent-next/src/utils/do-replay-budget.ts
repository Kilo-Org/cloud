import { withCallScope } from '@kilocode/worker-utils';

const ADDED_WAIT_BUDGET_MS = 500;
const TIMER_DISPATCH_RESERVE_MS = 25;

export interface DOReplayBudget {
  readonly signal?: AbortSignal;
  readonly callerDeadlineAt?: number;
  replay<T>(operation: () => Promise<T>, rejectedAt: number): Promise<ReplayResult<T>>;
}
type ReplayResult<T> = { addedWaitMs: number } & (
  | { outcome: 'recovered'; value: T }
  | { outcome: 'cancelled' | 'timed_out' | 'failed'; cause?: unknown }
);

export function createDOReplayBudget(
  signal?: AbortSignal,
  callerDeadlineAt = Infinity,
  addedWaitBudgetMs = ADDED_WAIT_BUDGET_MS
): DOReplayBudget {
  let remainingMs = addedWaitBudgetMs - TIMER_DISPATCH_RESERVE_MS;
  // A shared budget can serve concurrent replays. Their jitter and RPC waits
  // overlap in wall-clock time, so charge the union of active replay intervals
  // once rather than subtracting each replay's elapsed time separately.
  let activeReplays = 0;
  let activeSince: number | undefined;

  return {
    ...(signal === undefined ? {} : { signal }),
    callerDeadlineAt,
    async replay<T>(operation: () => Promise<T>, rejectedAt: number): Promise<ReplayResult<T>> {
      const now = Date.now();
      const activeElapsedMs = activeSince === undefined ? 0 : now - activeSince;
      const availableMs = Math.max(0, remainingMs - activeElapsedMs);
      const deadlineAt = Math.min(rejectedAt + availableMs, callerDeadlineAt);
      const jitterMs = 25 + Math.random() * 75;
      if (signal?.aborted || now + jitterMs >= deadlineAt) {
        return {
          outcome: signal?.aborted ? 'cancelled' : 'timed_out',
          addedWaitMs: 0,
        };
      }

      if (activeReplays === 0) activeSince = now;
      activeReplays += 1;
      try {
        const value = await withCallScope(
          { deadlineAt, ...(signal === undefined ? {} : { signal }) },
          async scopeSignal => {
            const waited = Promise.withResolvers<void>();
            const onAbort = () => {
              clearTimeout(timer);
              scopeSignal.removeEventListener('abort', onAbort);
              waited.resolve();
            };
            const timer = setTimeout(() => {
              scopeSignal.removeEventListener('abort', onAbort);
              waited.resolve();
            }, jitterMs);
            scopeSignal.addEventListener('abort', onAbort, { once: true });
            if (scopeSignal.aborted) onAbort();
            try {
              await waited.promise;
              scopeSignal.throwIfAborted();
              try {
                return await operation();
              } catch (cause) {
                throw new Error('Durable Object replay RPC failed', { cause });
              }
            } finally {
              clearTimeout(timer);
              scopeSignal.removeEventListener('abort', onAbort);
            }
          }
        );
        return { outcome: 'recovered', addedWaitMs: Date.now() - rejectedAt, value };
      } catch (cause) {
        const outcome = signal?.aborted
          ? 'cancelled'
          : Date.now() >= deadlineAt
            ? 'timed_out'
            : 'failed';
        return { outcome, addedWaitMs: Date.now() - rejectedAt, cause };
      } finally {
        activeReplays -= 1;
        if (activeReplays === 0 && activeSince !== undefined) {
          remainingMs = Math.max(0, remainingMs - (Date.now() - activeSince));
          activeSince = undefined;
        }
      }
    },
  };
}
