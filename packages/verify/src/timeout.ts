/**
 * A cancellable timeout for one dependency call.
 *
 * `AbortSignal.timeout` leaves its timer alive until it fires even when the call succeeds at
 * once. Inside a hibernatable Durable Object that timer pins the isolate for its full budget
 * (2.5-7.5 s here) after every fetch. This helper owns an {@link AbortController} instead and
 * clears the timer in `finally`, so a call that settles early leaves nothing behind; a call
 * that runs past `timeoutMs` is aborted with a `TimeoutError` reason, exactly as
 * `AbortSignal.timeout` would abort it. The signal covers the whole call — the fetch and the
 * reading of its body — because callers pass the settled promise's work as `fn`.
 */
export async function withTimeoutSignal<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  }, timeoutMs);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
