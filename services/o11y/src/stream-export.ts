/**
 * How long a Pipelines send may run before it is reported. A healthy send finishes in
 * milliseconds; several seconds means Pipelines is applying backpressure.
 */
const SLOW_SEND_MS = 5_000;

export type MetricsStream = 'api_metrics' | 'session_metrics';

/**
 * Schedule a Pipelines stream write in the invocation context. The caller never awaits it,
 * because a stalled Pipelines stream must not become the caller's latency or error. A send
 * that finishes slowly, or rejects, is logged with its duration and error class. The log
 * carries no session, user or organization identifiers.
 */
export function scheduleStreamSend(
  stream: MetricsStream,
  send: () => Promise<void>,
  waitUntil: (promise: Promise<unknown>) => void
): void {
  const startedAt = Date.now();
  waitUntil(
    (async () => {
      try {
        await send();
      } catch (error) {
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

      const durationMs = Date.now() - startedAt;
      if (durationMs >= SLOW_SEND_MS) {
        console.warn(JSON.stringify({ event: 'o11y_metrics_export_slow', stream, durationMs }));
      }
    })()
  );
}

/** A fixed label for a caught value; a message or stack can quote request data. */
function errorClassName(error: unknown): string {
  if (!(error instanceof Error)) return 'non_error';
  return /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(error.name) ? error.name : 'Error';
}
