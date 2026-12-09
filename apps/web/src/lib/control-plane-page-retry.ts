/** A page read is idempotent, so one bounded replay recovers a transient refusal. */
export const PAGE_READ_RETRY_DELAY_MS = 250;

/**
 * Run one idempotent control-plane page read, replaying it once while the
 * caller's deadline still allows. A worker 503, a dropped connection or a cold
 * Durable Object is a single observation, not proof the stored page is
 * unreadable, so it must not fail the whole transcript.
 */
export async function readPageWithRetry<T>(read: () => Promise<T>, deadlineAt: number): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (Date.now() + PAGE_READ_RETRY_DELAY_MS >= deadlineAt) throw error;
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, PAGE_READ_RETRY_DELAY_MS);
    await promise;
    return await read();
  }
}
