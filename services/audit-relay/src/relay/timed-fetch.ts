/**
 * Bounds the request and its response reader, forwarding caller cancellation when present.
 * Clear the timer on completion so successful requests don't hold the isolate awake. Every caller
 * sends a credential, so a redirect is an error rather than a hop that could carry it elsewhere.
 */
export async function timedFetch<T>(
  http: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  what: string,
  consume: (response: Response) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  const outer = init.signal;
  const forward = () => controller.abort(outer?.reason);
  if (outer?.aborted) controller.abort(outer.reason);
  else outer?.addEventListener('abort', forward, { once: true });
  const timer = setTimeout(
    () => controller.abort(new DOMException(`${what} timed out`, 'TimeoutError')),
    timeoutMs
  );
  try {
    return await consume(
      await http(url, { ...init, redirect: 'manual', signal: controller.signal })
    );
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', forward);
  }
}
