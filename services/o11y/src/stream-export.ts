/**
 * How long a Pipelines send may run before it is reported. A healthy send finishes in
 * milliseconds; several seconds means Pipelines is applying backpressure.
 */
const SLOW_SEND_MS = 5_000;

/**
 * How long an in-flight send may remain unsettled before another invocation reclaims its
 * isolate-wide slot. A send cancelled by the platform never settles, so without this
 * bound it would hold the slot for the lifetime of the isolate.
 */
const STALE_SEND_MS = 30_000;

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

interface InvocationStreamState {
  open: PendingBatch | null;
  queue: PendingBatch[];
  inFlight: number;
  waiting: boolean;
  wake: (() => void) | null;
  detach: () => void;
}

interface SendLease {
  startedAt: number;
  released: boolean;
  state: InvocationStreamState;
}

interface PipelineStreamState {
  inFlight: Set<SendLease>;
  queuedRecords: number;
  droppedLogged: boolean;
  waiters: InvocationStreamState[];
}

type WaitUntil = (promise: Promise<unknown>) => void;

const pipelineStates = new WeakMap<StreamPipeline, Map<MetricsStream, PipelineStreamState>>();

const invocationStates = new WeakMap<
  WaitUntil,
  WeakMap<StreamPipeline, Map<MetricsStream, InvocationStreamState>>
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
 * once the batch reaches MAX_BATCH_SIZE. Batches and their promises are owned per
 * invocation context so concurrent requests sharing a pipeline binding never share
 * batches or promises. Across invocation contexts, MAX_IN_FLIGHT_SENDS concurrent sends
 * and MAX_QUEUED_RECORDS retained records are bounded per (pipeline, stream) pair;
 * pending batches drain FIFO as sends settle and excess records are shed. Another
 * invocation is only woken to run its own send continuation, never sent from the
 * settling invocation's context. The waitUntil argument is only a weak lookup key and is
 * not captured by send continuations. The caller never awaits the send, because a
 * stalled Pipelines stream must not become the caller's latency or error. A send that is
 * still pending at the threshold, finishes slowly, or rejects is logged once with its
 * duration and, for a rejection, its error class. The log carries no session, user or
 * organization identifiers.
 */
export function scheduleStreamSend<RecordType>(
  pipeline: { send(records: RecordType[]): Promise<unknown> },
  stream: MetricsStream,
  record: RecordType,
  waitUntil: WaitUntil
): void {
  const sender: StreamPipeline = pipeline;
  let streams = pipelineStates.get(sender);
  if (!streams) {
    streams = new Map();
    pipelineStates.set(sender, streams);
  }
  let pipelineState = streams.get(stream);
  if (!pipelineState) {
    const created: PipelineStreamState = {
      inFlight: new Set(),
      queuedRecords: 0,
      droppedLogged: false,
      waiters: [],
    };
    pipelineState = created;
    streams.set(stream, created);
  }

  pruneStaleInFlight(pipelineState, sender, stream);
  if (
    pipelineState.inFlight.size >= MAX_IN_FLIGHT_SENDS &&
    pipelineState.queuedRecords >= MAX_QUEUED_RECORDS
  ) {
    if (!pipelineState.droppedLogged) {
      pipelineState.droppedLogged = true;
      logDropped(stream);
    }
    wakeNextWaiter(pipelineState);
    return;
  }

  let invocations = invocationStates.get(waitUntil);
  if (!invocations) {
    invocations = new WeakMap();
    invocationStates.set(waitUntil, invocations);
  }
  let invocationStreams = invocations.get(sender);
  if (!invocationStreams) {
    invocationStreams = new Map();
    invocations.set(sender, invocationStreams);
  }

  let state = invocationStreams.get(stream);
  if (!state) {
    const streamsForInvocation = invocationStreams;
    const created: InvocationStreamState = {
      open: null,
      queue: [],
      inFlight: 0,
      waiting: false,
      wake: null,
      detach: () => {
        if (streamsForInvocation.get(stream) === created) streamsForInvocation.delete(stream);
      },
    };
    state = created;
    invocationStreams.set(stream, created);
  }

  const currentPipelineState = pipelineState;
  const current = state;
  if (!current.open) {
    const batch = createBatch();
    current.open = batch;
    queueMicrotask(() => onMicrotask(currentPipelineState, sender, stream, current, batch));
  }

  const open = current.open;
  open.records.push(record);
  currentPipelineState.queuedRecords++;
  waitUntil(open.promise);
  if (open.records.length >= MAX_BATCH_SIZE) {
    current.queue.push(open);
    current.open = null;
    requestDrain(currentPipelineState, sender, stream, current);
  } else {
    wakeNextWaiter(currentPipelineState);
  }
}

function onMicrotask(
  pipelineState: PipelineStreamState,
  sender: StreamPipeline,
  stream: MetricsStream,
  state: InvocationStreamState,
  batch: PendingBatch
): void {
  if (state.open !== batch) {
    maybeDetach(state);
    return;
  }
  if (state.waiting) return;
  // While sends are saturated, keep coalescing records into this batch across microtask
  // turns until it fills up or an in-flight send settles and frees a slot.
  if (pipelineState.inFlight.size >= MAX_IN_FLIGHT_SENDS) {
    if (state.inFlight === 0) enqueueWaiter(pipelineState, sender, stream, state);
    return;
  }
  state.queue.push(batch);
  state.open = null;
  requestDrain(pipelineState, sender, stream, state);
}

function requestDrain(
  pipelineState: PipelineStreamState,
  sender: StreamPipeline,
  stream: MetricsStream,
  state: InvocationStreamState
): void {
  pruneStaleInFlight(pipelineState, sender, stream);
  if (state.waiting) {
    if (pipelineState.inFlight.size < MAX_IN_FLIGHT_SENDS) wakeNextWaiter(pipelineState);
    return;
  }

  while (pipelineState.inFlight.size < MAX_IN_FLIGHT_SENDS) {
    let batch = state.queue.shift();
    if (!batch && state.open) {
      batch = state.open;
      state.open = null;
    }
    if (!batch) break;
    dispatchBatch(pipelineState, sender, stream, state, batch);
  }

  if (hasPendingWork(state)) {
    // An invocation with its own send in flight drains its remaining batches from that
    // send's completion in its own context. A different invocation waits for a wake.
    if (state.inFlight === 0) enqueueWaiter(pipelineState, sender, stream, state);
  } else {
    maybeDetach(state);
  }

  if (pipelineState.inFlight.size < MAX_IN_FLIGHT_SENDS) {
    wakeNextWaiter(pipelineState);
  }
}

function dispatchBatch(
  pipelineState: PipelineStreamState,
  sender: StreamPipeline,
  stream: MetricsStream,
  state: InvocationStreamState,
  batch: PendingBatch
): void {
  pipelineState.queuedRecords -= batch.records.length;
  if (pipelineState.queuedRecords < MAX_QUEUED_RECORDS) pipelineState.droppedLogged = false;
  const lease: SendLease = { startedAt: Date.now(), released: false, state };
  pipelineState.inFlight.add(lease);
  state.inFlight++;
  const dispatched = batch;
  void sendBatch(sender, stream, dispatched.records).finally(() => {
    if (!lease.released) {
      lease.released = true;
      pipelineState.inFlight.delete(lease);
      lease.state.inFlight--;
    }
    dispatched.settle();
    requestDrain(pipelineState, sender, stream, lease.state);
  });
}

function enqueueWaiter(
  pipelineState: PipelineStreamState,
  sender: StreamPipeline,
  stream: MetricsStream,
  state: InvocationStreamState
): void {
  if (state.waiting) return;
  state.waiting = true;
  pipelineState.waiters.push(state);

  let resolveWake!: () => void;
  const wakePromise = new Promise<void>(resolve => {
    resolveWake = resolve;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wake = () => {
    if (!state.waiting) return;
    state.waiting = false;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    state.wake = null;
    const index = pipelineState.waiters.indexOf(state);
    if (index !== -1) pipelineState.waiters.splice(index, 1);
    resolveWake();
  };
  state.wake = wake;
  timer = setTimeout(() => {
    timer = undefined;
    pruneStaleInFlight(pipelineState, sender, stream);
    wake();
  }, STALE_SEND_MS);
  // The continuation is registered in the waiting invocation's context, so its own
  // sender.send() starts in that invocation's context, never in the settling sender's.
  void wakePromise.then(() => {
    requestDrain(pipelineState, sender, stream, state);
  });
}

function wakeNextWaiter(pipelineState: PipelineStreamState): void {
  if (pipelineState.inFlight.size >= MAX_IN_FLIGHT_SENDS) return;
  while (pipelineState.waiters.length > 0) {
    const next = pipelineState.waiters.shift();
    if (!next || !next.waiting || !next.wake) continue;
    next.wake();
    return;
  }
}

function pruneStaleInFlight(
  pipelineState: PipelineStreamState,
  sender: StreamPipeline,
  stream: MetricsStream
): number {
  if (pipelineState.inFlight.size === 0) return 0;
  const cutoff = Date.now() - STALE_SEND_MS;
  let pruned = 0;
  for (const lease of pipelineState.inFlight) {
    if (lease.startedAt <= cutoff) {
      lease.released = true;
      pipelineState.inFlight.delete(lease);
      lease.state.inFlight--;
      // The abandoned invocation still owns any pending batches; make them dispatchable again.
      if (lease.state.inFlight === 0) {
        if (hasPendingWork(lease.state)) {
          if (!lease.state.waiting) enqueueWaiter(pipelineState, sender, stream, lease.state);
        } else if (!lease.state.waiting) {
          maybeDetach(lease.state);
        }
      }
      pruned++;
    }
  }
  return pruned;
}

function hasPendingWork(state: InvocationStreamState): boolean {
  return state.open !== null || state.queue.length > 0;
}

function maybeDetach(state: InvocationStreamState): void {
  if (state.open === null && state.queue.length === 0 && state.inFlight === 0 && !state.waiting) {
    state.detach();
  }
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
