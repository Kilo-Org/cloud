import { withDORetry } from './do-retry.js';

const ADDED_WAIT_BUDGET_MS = 500;
const TIMER_DISPATCH_RESERVE_MS = 25;

export type DOReplayBudget = ReturnType<typeof createDOReplayBudget>;
type ReplayResult<T> = { addedWaitMs: number } & (
  | { outcome: 'recovered'; value: T }
  | { outcome: 'cancelled' | 'timed_out' | 'failed'; cause?: unknown }
);

export function createDOReplayBudget(signal?: AbortSignal, callerDeadlineAt = Infinity) {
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
        const value = await withDORetry(
          () => operation,
          async run => {
            await new Promise(resolve => setTimeout(resolve, jitterMs));
            signal?.throwIfAborted();
            if (Date.now() >= deadlineAt)
              throw new Error('Durable Object replay deadline exceeded');
            try {
              return await run();
            } catch (cause) {
              throw new Error('Durable Object replay RPC failed', { cause });
            }
          },
          'bounded DO replay',
          { maxAttempts: 1, baseBackoffMs: 0, maxBackoffMs: 0, scope: { deadlineAt, signal } }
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
