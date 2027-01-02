/**
 * Per-call request-latency sampler for the mobile app.
 *
 * Pure and total: no React Native or Expo import, so the node vitest project
 * can import it — the same discipline as `network-errors.ts`. The app measures
 * `ttfbMs` (time to response headers) and `totalMs` (the caller's body read)
 * for every tRPC response whose body the caller reads, buffers the samples, and
 * hands them to a `send` callback in batches. The sample shape mirrors the
 * `latency-ingest` worker's schema.
 *
 * The ingest endpoint is optional at the config boundary: a missing
 * `LATENCY_INGEST_URL` never fails a build — `lib/config.ts` resolves the
 * committed production default — and the sampler stays off when that resolved
 * endpoint is empty.
 */

import { REQUEST_ID_HEADER } from '@kilocode/app-shared/app-version';
import {
  type LatencyBatch,
  type LatencySample,
  MAX_BATCH_SAMPLES,
  MAX_PAYLOAD_BYTES,
} from '@kilocode/app-shared/observability';
import {
  isTrpcResponseErrorStatus,
  requestUrlString,
  TRPC_BATCH_SEPARATOR,
  TRPC_PATH,
  trpcProcedureText,
} from '@/lib/telemetry/request-target';

export {
  type LatencyBatch,
  type LatencySample,
  MAX_BATCH_SAMPLES,
  MAX_PAYLOAD_BYTES,
} from '@kilocode/app-shared/observability';

/** Request header carrying the per-call id the server logs on its timing line. */
export const LATENCY_REQUEST_ID_HEADER = REQUEST_ID_HEADER;

/** Flush a batch this long after its first pending sample. */
export const FLUSH_INTERVAL_MS = 5000;

/** Hands a batch to the ingest transport. Never throws into the caller. */
type LatencySend = (batch: LatencyBatch) => void | Promise<void>;

/** Schedules a flush and returns its cancel function. */
type LatencySchedule = (callback: () => void, delayMs: number) => () => void;

export type LatencyBufferOptions = {
  send: LatencySend;
  now: () => number;
  schedule: LatencySchedule;
};

export type LatencyBuffer = {
  record: (sample: LatencySample) => void;
  flush: () => void;
};

export type LatencyFetchOptions = {
  now: () => number;
  newId: () => string;
};

export function trpcProceduresFromUrl(url: string): string[] {
  return (trpcProcedureText(url) ?? '')
    .split(TRPC_BATCH_SEPARATOR)
    .filter(procedure => procedure.length > 0);
}

const utf8Encoder = new TextEncoder();

/** UTF-8 size of the serialized `{ samples: [] }` wrapper. */
const EMPTY_BATCH_BYTES = utf8Encoder.encode(JSON.stringify({ samples: [] })).byteLength;

/** Await an async `send` without letting its rejection reach app code. */
async function swallow(result: Promise<void>): Promise<void> {
  try {
    await result;
  } catch {
    // Async telemetry failures never reach app code.
  }
}

/**
 * Buffer latency samples and hand them to `send` in batches. A batch flushes
 * when it reaches `MAX_BATCH_SAMPLES`, when `FLUSH_INTERVAL_MS` has passed
 * since its first pending sample, or on an explicit `flush()`. The oldest
 * samples are dropped when the serialized batch would exceed
 * `MAX_PAYLOAD_BYTES`. Telemetry never throws into app code.
 */
export function createLatencyBuffer({ send, now, schedule }: LatencyBufferOptions): LatencyBuffer {
  let samples: LatencySample[] = [];
  let sampleBytes: number[] = [];
  let batchBytes = EMPTY_BATCH_BYTES;
  let firstPendingAt: number | undefined = undefined;
  let cancelScheduled: (() => void) | undefined = undefined;

  function clearScheduled(): void {
    const cancel = cancelScheduled;
    cancelScheduled = undefined;
    if (cancel === undefined) {
      return;
    }
    try {
      cancel();
    } catch {
      // A hostile timer cancel must not reach app code either.
    }
  }

  function trimToPayloadCap(): void {
    while (samples.length > 0 && batchBytes > MAX_PAYLOAD_BYTES) {
      samples.shift();
      const removedBytes = sampleBytes.shift() ?? 0;
      batchBytes -= removedBytes;
      if (samples.length > 0) {
        batchBytes -= 1;
      }
    }
    if (samples.length === 0) {
      batchBytes = EMPTY_BATCH_BYTES;
      clearScheduled();
      firstPendingAt = undefined;
    }
  }

  function flush(): void {
    clearScheduled();
    firstPendingAt = undefined;
    if (samples.length === 0) {
      return;
    }
    const batch: LatencyBatch = { samples };
    samples = [];
    sampleBytes = [];
    batchBytes = EMPTY_BATCH_BYTES;
    try {
      const result = send(batch);
      if (result instanceof Promise) {
        void swallow(result);
      }
    } catch {
      // Telemetry must never throw into app code.
    }
  }

  function record(sample: LatencySample): void {
    let bytes = 0;
    try {
      bytes = utf8Encoder.encode(JSON.stringify(sample)).byteLength;
    } catch {
      // An unserializable sample is dropped; telemetry never throws into app code.
      return;
    }
    const at = now();
    if (samples.length === 0) {
      firstPendingAt = at;
    } else {
      batchBytes += 1;
    }
    samples.push(sample);
    sampleBytes.push(bytes);
    batchBytes += bytes;
    trimToPayloadCap();
    if (samples.length === 0) {
      return;
    }
    if (samples.length >= MAX_BATCH_SAMPLES) {
      flush();
      return;
    }
    if (firstPendingAt !== undefined && at - firstPendingAt >= FLUSH_INTERVAL_MS) {
      flush();
      return;
    }
    cancelScheduled ??= schedule(flush, FLUSH_INTERVAL_MS);
  }

  return { record, flush };
}

/** Copy the caller's headers and set the per-call request id, replacing any
 *  stale value so exactly one id travels per call. */
function headersWithRequestId(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  requestId: string
): Headers {
  const source = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  const headers = new Headers(source);
  headers.set(LATENCY_REQUEST_ID_HEADER, requestId);
  return headers;
}

type LatencyTarget = Omit<LatencySample, 'ttfbMs' | 'totalMs'>;

/**
 * Record one sample when the caller's own body read settles. The response keeps
 * its identity: `json` and `text` are wrapped on that instance, so the sampler
 * observes the read the caller makes instead of making one of its own. React
 * Native's fetch polyfill stores the body as a native Blob and decodes it on
 * every read, so the previous `response.clone().text()` read and decoded the
 * whole payload a second time — twice the CPU and the peak string memory for
 * each call, including multi-megabyte transcript pages. `ttfbMs` still comes
 * from the headers; `totalMs` is when the caller's read settled, a rejection
 * included (the caller waited for that failure too). A response whose body the
 * caller never reads records no sample: there is no body read to time.
 */
function instrumentBodyRead(args: {
  response: Response;
  startedAt: number;
  ttfbMs: number;
  sample: LatencyTarget;
  now: () => number;
  buffer: LatencyBuffer;
}): void {
  const { response, startedAt, ttfbMs, sample, now, buffer } = args;
  let settled = false;
  const settle = (): void => {
    if (settled) {
      return;
    }
    settled = true;
    try {
      buffer.record({ ...sample, ttfbMs, totalMs: now() - startedAt });
    } catch {
      // Telemetry must never replace the caller's own read with a throw.
    }
  };

  const readJson = response.json.bind(response);
  const readText = response.text.bind(response);

  // `json` delegates to `text` in some fetch implementations, so both readers
  // settle the same read; `settled` keeps that to one sample.
  const measuredJson: Response['json'] = async () => {
    try {
      return await readJson();
    } finally {
      settle();
    }
  };
  const measuredText: Response['text'] = async () => {
    try {
      return await readText();
    } finally {
      settle();
    }
  };

  Object.defineProperty(response, 'json', {
    configurable: true,
    writable: true,
    value: measuredJson,
  });
  Object.defineProperty(response, 'text', {
    configurable: true,
    writable: true,
    value: measuredText,
  });
}

/**
 * Wrap a fetch implementation so every `/api/trpc/` call records one latency
 * sample: `ttfbMs` when the response headers arrive and `totalMs` when the
 * caller's own body read settles. The response keeps its identity, only its
 * body readers are wrapped (`instrumentBodyRead`), and a rejection is re-thrown
 * unchanged with nothing recorded.
 */
export function createLatencyFetch(
  baseFetch: typeof fetch,
  buffer: LatencyBuffer,
  { now, newId }: LatencyFetchOptions
): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = requestUrlString(input);
    const requestId = newId();
    const headers = headersWithRequestId(input, init, requestId);
    const startedAt = now();

    const response = await baseFetch(input, { ...init, headers });

    if (!url.includes(TRPC_PATH)) {
      return response;
    }

    const ttfbMs = now() - startedAt;
    instrumentBodyRead({
      response,
      startedAt,
      ttfbMs,
      sample: {
        requestId,
        procedures: trpcProceduresFromUrl(url),
        status: response.status,
        // A batched call answers 207 when it mixes results and errors, and the
        // app counts that as a failed call (`isResponseError` in `lib/trpc.ts`),
        // so a mixed batch is not `ok` even though 207 is a 2xx status.
        ok: !isTrpcResponseErrorStatus(response.status),
      },
      now,
      buffer,
    });

    return response;
  };
}
