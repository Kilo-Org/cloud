/**
 * Settles with `promise`, or rejects with the signal's reason as soon as `signal` aborts, even when
 * the work behind `promise` ignores the signal. The work itself is left to finish, so a shared read
 * it started (an STS revalidation, a DNS query) is not cut short for its other waiters.
 */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  const settled = Promise.withResolvers<T>();
  const onAbort = () => settled.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  promise
    .then(settled.resolve, settled.reject)
    .finally(() => signal.removeEventListener('abort', onAbort));
  return settled.promise;
}
