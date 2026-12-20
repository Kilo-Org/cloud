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
 * Maximum number of concurrent Pipelines sends for one (pipeline, stream) pair. When a
 * send is in flight, newly scheduled records are coalesced into pending batches instead
 * of starting additional concurrent downstream writes.
 */
export const MAX_IN_FLIGHT_SENDS = 1;

/**
 * Maximum number of records retained for one (pipeline, stream) pair while a send is in
 * flight. Additional records are shed so a prolonged Pipelines stall cannot grow isolate
 * memory without bound.
 */
export const MAX_QUEUED_RECORDS = 1000;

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

interface StreamState {
  inFlight: number;
  open: PendingBatch | null;
  queue: PendingBatch[];
  queuedRecords: number;
  droppedLogged: boolean;
}

type WaitUntil = (promise: Promise<unknown>) => void;

const streamStates = new WeakMap<
  WaitUntil,
  WeakMap<StreamPipeline, Map<MetricsStream, StreamState>>
>();

function logSlowSend(stream: MetricsStream, durationMs: number): void {
  console.warn(JSON.stringify({ event: 'o11y_metrics_export_slow', stream, durationMs }));
}

function logDropped(stream: MetricsStream): void {
  console.warn(JSON.stringify({ event: 'o11y_metrics_export_dropped', stream }));
}

function createBatch(): PendingBatch {
  let settle!: () => void;
  const promise = new Promise<void>(resolve => {
    settle = resolve;
  });
  return { records: [], settle, promise };
}

/**
 * Schedule a Pipelines stream write in the invocation context. Records for the same
 * (waitUntil, pipeline, stream) tuple scheduled within one microtask turn are coalesced
 * into a single `send(records)` call with one watchdog timer, and are sent immediately
 * once the batch reaches MAX_BATCH_SIZE. At most MAX_IN_FLIGHT_SENDS sends run
 * concurrently per tuple; records arriving while saturated coalesce into pending batches
 * (up to MAX_BATCH_SIZE each) and drain FIFO as sends settle, shedding records beyond
 * MAX_QUEUED_RECORDS. State is scoped per invocation context so concurrent requests
 * sharing a pipeline binding never share batches or promises. The caller never awaits
 * the send, because a stalled Pipelines stream must not become the caller's latency or
 * error. A send that is still pending at the threshold, finishes
 * slowly, or rejects is logged once with its duration and, for a rejection, its error
 * class. The log carries no session, user or organization identifiers.
 */
export function scheduleStreamSend<RecordType>(
  pipeline: { send(records: RecordType[]): Promise<unknown> },
  stream: MetricsStream,
  record: RecordType,
  waitUntil: WaitUntil
): void {
  const sender: StreamPipeline = pipeline;
  let pipelines = streamStates.get(waitUntil);
  if (!pipelines) {
    pipelines = new WeakMap();
    streamStates.set(waitUntil, pipelines);
  }
  let streams = pipelines.get(sender);
  if (!streams) {
    streams = new Map();
    pipelines.set(sender, streams);
  }

  let state = streams.get(stream);
  if (!state) {
    const created: StreamState = {
      inFlight: 0,
      open: null,
      queue: [],
      queuedRecords: 0,
      droppedLogged: false,
    };
    state = created;
    streams.set(stream, created);
  }

  if (state.inFlight >= MAX_IN_FLIGHT_SENDS && state.queuedRecords >= MAX_QUEUED_RECORDS) {
    if (!state.droppedLogged) {
      state.droppedLogged = true;
      logDropped(stream);
    }
    return;
  }

  if (!state.open) {
    const batch = createBatch();
    state.open = batch;
    const current = state;
    queueMicrotask(() => onMicrotask(waitUntil, sender, stream, current, batch));
  }

  const open = state.open;
  open.records.push(record);
  state.queuedRecords++;
  waitUntil(open.promise);
  if (open.records.length >= MAX_BATCH_SIZE) {
    state.queue.push(open);
    state.open = null;
    drain(waitUntil, sender, stream, state);
  }
}

function onMicrotask(
  waitUntil: WaitUntil,
  sender: StreamPipeline,
  stream: MetricsStream,
  state: StreamState,
  batch: PendingBatch
): void {
  if (state.open !== batch) {
    cleanup(waitUntil, sender, stream, state);
    return;
  }
  // While sends are saturated, keep coalescing records into this batch across microtask
  // turns until it fills up or an in-flight send settles and frees a slot.
  if (state.inFlight >= MAX_IN_FLIGHT_SENDS) return;
  state.queue.push(batch);
  state.open = null;
  drain(waitUntil, sender, stream, state);
}

function drain(
  waitUntil: WaitUntil,
  sender: StreamPipeline,
  stream: MetricsStream,
  state: StreamState
): void {
  if (state.inFlight >= MAX_IN_FLIGHT_SENDS) return;

  let batch = state.queue.shift();
  if (!batch && state.open) {
    batch = state.open;
    state.open = null;
  }

  if (!batch) {
    cleanup(waitUntil, sender, stream, state);
    return;
  }

  state.queuedRecords -= batch.records.length;
  if (state.queuedRecords < MAX_QUEUED_RECORDS) state.droppedLogged = false;
  state.inFlight++;
  const dispatched = batch;
  void sendBatch(sender, stream, dispatched.records).finally(() => {
    state.inFlight--;
    dispatched.settle();
    drain(waitUntil, sender, stream, state);
  });
}

function cleanup(
  waitUntil: WaitUntil,
  sender: StreamPipeline,
  stream: MetricsStream,
  state: StreamState
): void {
  if (state.inFlight > 0 || state.open || state.queue.length > 0) return;
  const pipelines = streamStates.get(waitUntil);
  if (!pipelines) return;
  const streams = pipelines.get(sender);
  if (!streams || streams.get(stream) !== state) return;
  streams.delete(stream);
  if (streams.size === 0) pipelines.delete(sender);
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
