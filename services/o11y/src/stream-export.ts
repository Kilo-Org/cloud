/**
 * How long a Pipelines send may run before it is reported. A healthy send finishes in
 * milliseconds; several seconds means Pipelines is applying backpressure.
 */
const SLOW_SEND_MS = 5_000;

/**
 * Maximum number of records buffered for one (pipeline, stream) pair before the batch is
 * sent immediately instead of waiting for the microtask turn to end.
 */
export const MAX_BATCH_SIZE = 100;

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

interface StreamPipeline {
  send(records: unknown[]): Promise<unknown>;
}

interface PendingBatch {
  records: unknown[];
  settle: () => void;
  promise: Promise<void>;
}

const pendingBatches = new WeakMap<StreamPipeline, Map<MetricsStream, PendingBatch>>();

function logSlowSend(stream: MetricsStream, durationMs: number): void {
  console.warn(JSON.stringify({ event: 'o11y_metrics_export_slow', stream, durationMs }));
}

/**
 * Schedule a Pipelines stream write in the invocation context. Records for the same
 * (pipeline, stream) pair scheduled within one microtask turn are coalesced into a single
 * `send(records)` call with one watchdog timer, and are sent immediately once the batch
 * reaches MAX_BATCH_SIZE. The caller never awaits the send, because a stalled Pipelines
 * stream must not become the caller's latency or error. A send that is still pending at the
 * threshold, finishes slowly, or rejects is logged once with its duration and, for a
 * rejection, its error class. The log carries no session, user or organization identifiers.
 */
export function scheduleStreamSend<RecordType>(
  pipeline: { send(records: RecordType[]): Promise<unknown> },
  stream: MetricsStream,
  record: RecordType,
  waitUntil: (promise: Promise<unknown>) => void
): void {
  const sender: StreamPipeline = pipeline;
  let streams = pendingBatches.get(sender);
  if (!streams) {
    streams = new Map();
    pendingBatches.set(sender, streams);
  }

  let batch = streams.get(stream);
  if (!batch) {
    let settle!: () => void;
    const promise = new Promise<void>(resolve => {
      settle = resolve;
    });
    const created: PendingBatch = { records: [], settle, promise };
    batch = created;
    streams.set(stream, created);
    queueMicrotask(() => flushBatch(sender, stream, created));
  }

  batch.records.push(record);
  waitUntil(batch.promise);
  if (batch.records.length >= MAX_BATCH_SIZE) {
    flushBatch(sender, stream, batch);
  }
}

function flushBatch(sender: StreamPipeline, stream: MetricsStream, batch: PendingBatch): void {
  const streams = pendingBatches.get(sender);
  if (!streams || streams.get(stream) !== batch) return;
  streams.delete(stream);
  if (streams.size === 0) pendingBatches.delete(sender);

  const records = batch.records;
  void sendBatch(sender, stream, records).finally(batch.settle);
}

async function sendBatch(
  sender: StreamPipeline,
  stream: MetricsStream,
  records: unknown[]
): Promise<void> {
  const startedAt = Date.now();
  let slowLogged = false;
  // A send cancelled by the platform never settles, so the threshold reports it rather
  // than waiting for a completion that cannot arrive.
  const slowTimer = setTimeout(() => {
    slowLogged = true;
    logSlowSend(stream, Date.now() - startedAt);
  }, SLOW_SEND_MS);

  try {
    await sender.send(records);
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
}

/** A fixed label for a caught value; a message, stack or name can quote request data. */
function errorClassName(error: unknown): string {
  if (!(error instanceof Error)) return 'non_error';
  const safeClass = SAFE_ERROR_CLASSES.find(className => className === error.name);
  return safeClass ?? 'Error';
}
