/**
 * How long a Pipelines send may run before it is reported. A healthy send finishes in
 * milliseconds; several seconds means Pipelines is applying backpressure.
 */
const SLOW_SEND_MS = 5_000;

/**
 * Error names known to come from the runtime and the platform. Any other name is replaced:
 * a caught error can carry request data in an invented name.
 */
const SAFE_ERROR_CLASSES = [
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'AbortError',
  'TimeoutError',
] as const;

export type MetricsStream = 'api_metrics' | 'session_metrics';

function logSlowSend(stream: MetricsStream, durationMs: number): void {
  console.warn(JSON.stringify({ event: 'o11y_metrics_export_slow', stream, durationMs }));
}

/**
 * Schedule a Pipelines stream write in the invocation context. The caller never awaits it,
 * because a stalled Pipelines stream must not become the caller's latency or error. A send
 * that is still pending at the threshold, finishes slowly, or rejects is logged once with
 * its duration and, for a rejection, its error class. The log carries no session, user or
 * organization identifiers.
 */
export function scheduleStreamSend(
  stream: MetricsStream,
  send: () => Promise<void>,
  waitUntil: (promise: Promise<unknown>) => void
): void {
  const startedAt = Date.now();
  waitUntil(
    (async () => {
      let slowLogged = false;
      // A send cancelled by the platform never settles, so the threshold reports it rather
      // than waiting for a completion that cannot arrive.
      const slowTimer = setTimeout(() => {
        slowLogged = true;
        logSlowSend(stream, Date.now() - startedAt);
      }, SLOW_SEND_MS);

      try {
        await send();
      } catch (error) {
        clearTimeout(slowTimer);
        console.error(
          JSON.stringify({
            event: 'o11y_metrics_export_failed',
            stream,
            durationMs: Date.now() - startedAt,
            errorClass: errorClassName(error),
          })
        );
        return;
      }

      clearTimeout(slowTimer);
      const durationMs = Date.now() - startedAt;
      if (!slowLogged && durationMs >= SLOW_SEND_MS) {
        logSlowSend(stream, durationMs);
      }
    })()
  );
}

/** A fixed label for a caught value; a message, stack or name can quote request data. */
function errorClassName(error: unknown): string {
  if (!(error instanceof Error)) return 'non_error';
  const safeClass = SAFE_ERROR_CLASSES.find(className => className === error.name);
  return safeClass ?? 'Error';
}
