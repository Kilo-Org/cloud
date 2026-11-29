/**
 * `http(url, init)` that aborts with a `TimeoutError` after `timeoutMs`, and with the caller's own
 * reason when `init.signal` aborts first. The timer is cleared as soon as the call settles:
 * `AbortSignal.timeout` keeps its timer pending for the full period, which holds a Durable Object
 * awake (and billed) after every fast answer.
 */
export async function timedFetch(
  http: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  what: string
): Promise<Response> {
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
    return await http(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', forward);
  }
}
