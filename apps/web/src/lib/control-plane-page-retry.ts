import { WORKER_CONNECT_RETRY_MIN_REMAINING_MS } from '@kilocode/web-shared/lib/worker-connect-retry';

/** A page read is idempotent, so one bounded replay recovers a transient refusal. */
export const PAGE_READ_RETRY_DELAY_MS = 250;

/** The control-plane page read a replay belongs to, as a fixed safe label. */
export type PageReadSource = 'session-ingest' | 'cloud-agent';

/**
 * One line per replayed page read: its source and whether the replay answered
 * or threw. The fields are fixed labels, so no session, request or error text
 * reaches the log and recovered failures stay countable.
 */
function logPageReadReplay(source: PageReadSource, outcome: 'answered' | 'failed'): void {
  console.log(JSON.stringify({ event: 'control_plane_page_read_replay', source, outcome }));
}

/**
 * Wait one replay delay when the caller's deadline still has the repository's
 * minimum runway for a second attempt, and answer whether that attempt is worth
 * starting. A timer is a lower bound, so the deadline is checked again after it:
 * a replay below the minimum could only time out and replace the original error
 * that named the real failure.
 */
export async function pauseBeforeReplay(deadlineAt: number): Promise<boolean> {
  if (deadlineAt - Date.now() < PAGE_READ_RETRY_DELAY_MS + WORKER_CONNECT_RETRY_MIN_REMAINING_MS) {
    return false;
  }
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, PAGE_READ_RETRY_DELAY_MS);
  await promise;
  return deadlineAt - Date.now() >= WORKER_CONNECT_RETRY_MIN_REMAINING_MS;
}

/**
 * Run one idempotent control-plane page read, replaying it once while the
 * caller's deadline still allows. A worker 503, a dropped connection or a cold
 * Durable Object is a single observation, not proof the stored page is
 * unreadable, so it must not fail the whole transcript.
 */
export async function readPageWithRetry<T>(
  read: () => Promise<T>,
  deadlineAt: number,
  source: PageReadSource
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!(await pauseBeforeReplay(deadlineAt))) throw error;
    try {
      const value = await read();
      logPageReadReplay(source, 'answered');
      return value;
    } catch (replayError) {
      logPageReadReplay(source, 'failed');
      throw replayError;
    }
  }
}
