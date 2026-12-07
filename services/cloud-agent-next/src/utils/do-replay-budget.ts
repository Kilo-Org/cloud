import { withCallScope } from '@kilocode/worker-utils';

const ADDED_WAIT_BUDGET_MS = 500;
const TIMER_DISPATCH_RESERVE_MS = 25;

export interface DOReplayBudget {
  replay<T>(operation: () => Promise<T>, rejectedAt: number): Promise<ReplayResult<T>>;
}
type ReplayResult<T> = { addedWaitMs: number } & (
  | { outcome: 'recovered'; value: T }
  | { outcome: 'cancelled' | 'timed_out' | 'failed'; cause?: unknown }
);

export function createDOReplayBudget(
  signal?: AbortSignal,
  callerDeadlineAt = Infinity
): DOReplayBudget {
  let remainingMs = ADDED_WAIT_BUDGET_MS - TIMER_DISPATCH_RESERVE_MS;
  return {
    async replay<T>(operation: () => Promise<T>, rejectedAt: number): Promise<ReplayResult<T>> {
      const deadlineAt = Math.min(rejectedAt + remainingMs, callerDeadlineAt);
      const jitterMs = 25 + Math.random() * 75;
      if (signal?.aborted || Date.now() + jitterMs >= deadlineAt) {
        return {
          outcome: signal?.aborted ? 'cancelled' : 'timed_out',
          addedWaitMs: 0,
        };
      }

      try {
        const value = await withCallScope(
          { deadlineAt, ...(signal === undefined ? {} : { signal }) },
          async scopeSignal => {
            const waited = Promise.withResolvers<void>();
            setTimeout(waited.resolve, jitterMs);
            await waited.promise;
            scopeSignal.throwIfAborted();
            try {
              return await operation();
            } catch (cause) {
              throw new Error('Durable Object replay RPC failed', { cause });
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
        remainingMs -= Date.now() - rejectedAt;
      }
    },
  };
}
