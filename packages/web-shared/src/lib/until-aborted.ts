import { untilAborted as untilAbortedBySignal } from '@kilocode/ai-gateway-secure-proxy-contracts';

export function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
  reason?: () => unknown
): Promise<T> {
  if (reason === undefined) return untilAbortedBySignal(work, signal);
  if (signal.aborted) {
    // A work that rejects after the abort won must not surface as an unhandled rejection.
    void work.catch(() => undefined);
    return new Promise<never>((_, reject) => reject(reason()));
  }
  const aborted = Promise.withResolvers<never>();
  let workSettled = false;
  const cleanup = () => {
    workSettled = true;
    signal.removeEventListener('abort', onAbort);
  };
  const onAbort = () => {
    // Defer so an already-settled work wins the race before reason() is evaluated.
    void Promise.resolve()
      .then(() => {
        if (workSettled) return;
        return reason();
      })
      .then(
        value => {
          if (!workSettled) aborted.reject(value);
        },
        error => {
          if (!workSettled) aborted.reject(error);
        }
      );
  };
  signal.addEventListener('abort', onAbort, { once: true });
  // Observes a later rejection and removes the abort listener once work settles.
  void work.then(cleanup, cleanup);
  return Promise.race([work, aborted.promise]);
}
