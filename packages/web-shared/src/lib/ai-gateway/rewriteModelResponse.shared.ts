import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { getReasoningEffortTimeoutSuggestion } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/request-helpers';
import { UpstreamTimeoutError } from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';
import {
  computeUsageQuote,
  vercelUsageQuote,
  getUpstreamBodyTermination,
  MAX_BUFFERED_UPSTREAM_BYTES,
  parseJson,
  readResponseText as readStreamResponseText,
  UpstreamResponseTooLargeError,
  type ParsedJson,
  type ReadResponseBody,
  type ResponseTiming,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';
import type {
  ChatCompletionsUsageTap,
  JustTheCostsUsageStats,
  MicrodollarUsageContext,
  VercelProviderMetaData,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { applyUsagePricing } from '@kilocode/web-shared/lib/ai-gateway/usage-cost';
import { isDelegatedBillingProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { withRequestId } from '@kilocode/web-shared/lib/ai-gateway/request-id';
import { reportedModelId } from '@kilocode/web-shared/lib/ai-gateway/reported-model';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import {
  getOutputHeaders,
  wrapInSafeNextResponse,
} from '@kilocode/web-shared/lib/ai-gateway/upstream-response-headers';
import { createUpstreamIdArchive } from '@kilocode/web-shared/lib/r2/upstream-id';
import { createParser, type EventSourceMessage } from 'eventsource-parser';
import { NextResponse } from 'next/server';

/**
 * Handle passed to the response pipeline so the upstream response body can be
 * captured for request logging while the response is being processed anyway.
 * This way the event stream is only processed once, instead of once for
 * logging and once for rewriting.
 */
export type RequestLogCapture = {
  /** Only the first generation ID is kept. */
  setGenerationId(id: string): void;
  setBody(text: string): void;
  setReadError(error: unknown, partialBody?: string): void;
  /** Only the log's copy was shortened. This is independent of response read errors. */
  onTruncated?(): void;
  /** Called when an SSE response body starts being rewritten. */
  onSseStreamStart?(): void;
  /** Called once per parsed SSE event payload while rewriting the stream. */
  onSseEvent?(event: unknown): void;
  /** Called when an SSE event could not be parsed. */
  onSseParseError?(error: unknown): void;
  /** Called once the body of a non-streamed JSON response has been read. */
  onJsonResponse?(text: string): void;
};

/**
 * Clients see the request's usage id, the `microdollar_usage.id` it is recorded under, as the
 * response id instead of the upstream provider's id. `onUpstreamId` receives every upstream id the
 * rewrite replaces, so it can be archived; see `UpstreamIdCapture`.
 */
export type ResponseIdRewrite = {
  usageId: string;
  onUpstreamId: (upstreamId: string) => void;
};

/**
 * Replaces the upstream response id in `value.id` with the usage id. A value without an id gets
 * none. Only response ids go through here, never tool call, content block or output item ids.
 */
export function rewriteResponseId(value: { id?: unknown }, ids: ResponseIdRewrite) {
  if (typeof value.id !== 'string' || value.id === '') return;
  ids.onUpstreamId(value.id);
  value.id = ids.usageId;
}

/**
 * A `ResponseIdRewrite` that archives the upstream ids it replaces under `usageId`. Call it in the
 * request scope, since the archive upload is scheduled with `after()` when this runs.
 * `upstreamIdFallback` is the id usage accounting read from the upstream response, which the
 * archive uses when the rewrite never saw one, such as after the client disconnected.
 */
export function archivedResponseIds(
  usageId: string,
  vercelRequestId: string | null,
  upstreamIdFallback?: Promise<string | null | undefined>,
  maxTokens?: number
): ResponseIdRewrite {
  const archive = createUpstreamIdArchive(usageId, vercelRequestId, maxTokens);
  if (upstreamIdFallback) archive?.captureUpstreamIdFallback(upstreamIdFallback);
  return { usageId, onUpstreamId: id => archive?.captureUpstreamId(id) };
}

export type ErrorBodyIds = {
  id?: unknown;
  generationId?: unknown;
  provider_metadata?: unknown;
  providerMetadata?: unknown;
};

function vercelGenerationId(metadata: unknown): string | undefined {
  if (!isRecord(metadata) || !isRecord(metadata.gateway)) return undefined;
  const { generationId } = metadata.gateway;
  return typeof generationId === 'string' && generationId !== '' ? generationId : undefined;
}

/**
 * Removes the upstream response id from an upstream error body that is forwarded: the top-level
 * `id` becomes the usage id, and Vercel's other copies, `generationId` and the provider metadata
 * that can hold `gateway.generationId`, are dropped. A body without a top-level id keeps none, but
 * the Vercel id it carried still goes to `onUpstreamId`. Mutates `body`.
 */
export function rewriteErrorBodyIds(body: ErrorBodyIds, ids: ResponseIdRewrite) {
  if (typeof body.id !== 'string' || body.id === '') {
    const vercelId =
      vercelGenerationId(body.provider_metadata) ??
      vercelGenerationId(body.providerMetadata) ??
      (typeof body.generationId === 'string' && body.generationId !== ''
        ? body.generationId
        : undefined);
    if (vercelId) ids.onUpstreamId(vercelId);
  }
  rewriteResponseId(body, ids);
  delete body.generationId;
  delete body.provider_metadata;
  delete body.providerMetadata;
}

/** Reports failures on the stream sent to the client, after HTTP headers are committed. */
export type StreamObserver = {
  onError(error: unknown): void;
  onReadError(): void;
  onCancel(): void;
};

export type RewriteResponseParams = {
  streamObserver?: StreamObserver;
  response: Response;
  usageContext: ResponseUsageContext;
  responseIds: ResponseIdRewrite;
  capture: RequestLogCapture | null;
  vercelRequestId: string | null;
  reasoningEffort: string | null;
  /** Only for the Cloud Agent runtime proxy caller; see `startFirstByteKeepAlive`. */
  keepAliveUntilFirstByte?: boolean;
  /** Usage accounting fed from the values this rewrite decoded and parsed. */
  usageTap?: ChatCompletionsUsageTap;
  requestStartedAt?: number;
};

export type ResponseUsageContext = Pick<
  MicrodollarUsageContext,
  'requested_model' | 'provider' | 'is_free' | 'user_byok' | 'api_kind' | 'pricing'
> & {
  /** Requested streaming mode; absent means the body format is decided by content type only. */
  isStreaming?: boolean;
};

export type ResponseUsage = {
  cost?: number;
  opencode?: { billing_source?: string; list_cost?: number };
  is_byok?: boolean | null;
  cost_details?: { upstream_inference_cost?: number | null };
  market_cost?: number;
  gateway_cost?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  completion_tokens_details?: { reasoning_tokens?: number };
  input_tokens?: number | null;
  output_tokens?: number;
  output_tokens_details?: { reasoning_tokens?: number; thinking_tokens?: number };
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};

export type ResponseMetadata = {
  id?: string;
  model?: string;
  provider_metadata?: VercelProviderMetaData;
  providerMetadata?: VercelProviderMetaData;
  /** Vercel's generation id, a second copy of the upstream response id. */
  generationId?: string;
};

export function rewriteResponseMetadata(value: ResponseMetadata, context: ResponseUsageContext) {
  if (value.model !== undefined) {
    value.model = reportedModelId(context.requested_model, value.model);
  }
  if (value.provider_metadata !== undefined || value.providerMetadata !== undefined) {
    delete value.provider_metadata;
    delete value.providerMetadata;
  }
  delete value.generationId;
}

/** Diagnostic copy only. See packages/web-shared/AGENTS.md, “Admission and billing”. */
export const MAX_CAPTURED_RESPONSE_BYTES = 32 * 1024 * 1024;
const SSE_PARSE_CHUNK_BYTES = 64 * 1024;
const CAPTURE_BLOCK_CHARS = 64 * 1024;
const SSE_CR = 0x0d;
const SSE_LF = 0x0a;
const SSE_CR_BYTES = new Uint8Array([SSE_CR]);
const SSE_CRLF_BYTES = new Uint8Array([SSE_CR, SSE_LF]);

type ResponseReadError = {
  errorType: 'timeout' | 'upstream_disconnect' | 'upstream_error';
  /** Already carries the request id suffix when one is available. */
  message: string;
};

function getResponseReadError(
  error: unknown,
  vercelRequestId: string | null | undefined,
  reasoningEffort: string | null
): ResponseReadError | null {
  if (typeof error !== 'object' || error === null || !('name' in error)) {
    return null;
  }

  if (error instanceof UpstreamResponseTooLargeError) {
    return {
      errorType: 'upstream_error',
      message: withRequestId(
        'The upstream response was too large and was stopped before it finished.',
        vercelRequestId
      ),
    };
  }

  const upstreamBodyTermination = getUpstreamBodyTermination(error);

  if (error.name === 'ResponseAborted' || upstreamBodyTermination === 'disconnect') {
    return {
      errorType: 'upstream_disconnect',
      message: withRequestId(
        'The upstream response was interrupted while streaming. The provider may have disconnected or the request may have timed out.' +
          getReasoningEffortTimeoutSuggestion(reasoningEffort),
        vercelRequestId
      ),
    };
  }

  // The gateway's own duration budget, not a provider timeout: the headers
  // arrived, so the stream was still open when the budget ran out.
  if (error instanceof UpstreamTimeoutError) {
    return {
      errorType: 'timeout',
      message: withRequestId(
        `The response reached the gateway's ${Math.round(error.limitMs / 1000)}-second duration limit and was stopped before it finished.` +
          getReasoningEffortTimeoutSuggestion(reasoningEffort),
        vercelRequestId
      ),
    };
  }

  if (error.name === 'TimeoutError' || upstreamBodyTermination === 'timeout') {
    return {
      errorType: 'timeout',
      message: withRequestId(
        'The upstream provider timed out while sending the response.' +
          getReasoningEffortTimeoutSuggestion(reasoningEffort),
        vercelRequestId
      ),
    };
  }

  return null;
}

export async function readResponseText(
  response: Response,
  headers: Headers,
  vercelRequestId: string | null | undefined,
  capture: RequestLogCapture | null,
  reasoningEffort: string | null,
  requestStartedAt?: number
): Promise<
  { text: string; timing: ResponseTiming } | { error: unknown; errorResponse: NextResponse }
> {
  try {
    let totalBytes = 0;
    let capturedPrefixBytes = 0;
    const capturedPrefixParts: Uint8Array[] = [];
    const onChunk = capture
      ? (chunk: Uint8Array, total: number) => {
          totalBytes = total;
          const remaining = MAX_CAPTURED_RESPONSE_BYTES - capturedPrefixBytes;
          if (remaining <= 0) return;
          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
          capturedPrefixParts.push(slice);
          capturedPrefixBytes += slice.byteLength;
        }
      : undefined;
    const { text, timing } = response.body
      ? await readStreamResponseText(response.body, requestStartedAt, onChunk)
      : { text: '', timing: { latency: null, generation_time: null } };
    if (!capture) return { text, timing };
    invokeCaptureHook(() => capture.onJsonResponse?.(text));
    if (totalBytes > MAX_CAPTURED_RESPONSE_BYTES) {
      invokeCaptureHook(() => capture.onTruncated?.());
      // Leave out a partial UTF-8 character at the end of the prefix.
      const prefix = new Uint8Array(capturedPrefixBytes);
      let offset = 0;
      for (const part of capturedPrefixParts) {
        prefix.set(part, offset);
        offset += part.byteLength;
      }
      capture.setBody(new TextDecoder().decode(prefix, { stream: true }));
    } else {
      capture.setBody(text);
    }
    return { text, timing };
  } catch (error) {
    const errorResponse = responseReadErrorResponse(
      error,
      headers,
      vercelRequestId,
      reasoningEffort
    );
    // Settle the capture so the after() callback awaiting it does not hang
    // and the request is still logged (without a response body).
    capture?.setReadError(error);
    if (!errorResponse) throw error;
    return { error, errorResponse };
  }
}

/**
 * The response for a body read that failed because the upstream disconnected, timed out or sent
 * too much, or null for any other read error.
 */
export function responseReadErrorResponse(
  error: unknown,
  headers: Headers,
  vercelRequestId: string | null | undefined,
  reasoningEffort: string | null
): NextResponse | null {
  const responseReadError = getResponseReadError(error, vercelRequestId, reasoningEffort);
  if (!responseReadError) return null;
  return NextResponse.json(
    {
      error: responseReadError.message,
      error_type: responseReadError.errorType,
      message: responseReadError.message,
    },
    { status: responseReadError.errorType === 'upstream_error' ? 502 : 503, headers }
  );
}

/**
 * Rewrites a non-streamed JSON body that was already read and parsed, in place with `mutate`. A
 * body that is not valid JSON, or whose JSON is not an object, passes through unchanged.
 */
export function rewriteJsonBody<Body extends object>(
  { text, json }: ReadResponseBody,
  init: ResponseInit,
  mutate: (body: Body) => void
): NextResponse {
  // Upstream returned invalid/empty JSON body — pass through as-is
  if (!('value' in json)) return new NextResponse(text, init);
  const body = json.value;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return new NextResponse(text, init);
  }
  mutate(body as Body);
  return NextResponse.json(body, init);
}

/**
 * Rewrites a non-streamed JSON response body in place with `mutate`. A body that is not valid
 * JSON, or whose JSON is not an object, passes through unchanged. A body that cannot be read
 * returns the read-error response.
 */
export async function rewriteJsonResponse<Body extends object>({
  response,
  headers,
  vercelRequestId,
  capture,
  reasoningEffort,
  mutate,
  requestStartedAt,
  onJsonParsed,
  onReadError,
}: {
  response: Response;
  headers: Headers;
  vercelRequestId: string | null | undefined;
  capture: RequestLogCapture | null;
  reasoningEffort: string | null;
  mutate: (body: Body) => void;
  requestStartedAt?: number;
  onJsonParsed?: (json: ParsedJson, timing: ResponseTiming) => void;
  onReadError?: (error: unknown) => void;
}): Promise<NextResponse> {
  // Read the body text once to avoid "Response body object should not be
  // disturbed or locked" errors that occur when `.clone().json()` fails.
  const textResult = await readResponseText(
    response,
    headers,
    vercelRequestId,
    capture,
    reasoningEffort,
    requestStartedAt
  );
  if ('errorResponse' in textResult) {
    onReadError?.(textResult.error);
    return textResult.errorResponse;
  }
  const { text, timing } = textResult;
  const json = parseJson(text);
  onJsonParsed?.(json, timing);
  return rewriteJsonBody(
    { text, json },
    { status: response.status, statusText: response.statusText, headers },
    mutate
  );
}

/**
 * Forwards an upstream error response with its status and headers, replacing only the top-level
 * response id of a JSON object body, and the Vercel copies of it (see `rewriteErrorBodyIds`). A body
 * that is not JSON, or not an object, passes through.
 */
export async function forwardErrorResponse(
  response: Response,
  responseIds: ResponseIdRewrite
): Promise<NextResponse> {
  if (!response.headers.get('content-type')?.includes('application/json')) {
    return wrapInSafeNextResponse(response);
  }
  return rewriteJsonResponse({
    response,
    headers: getOutputHeaders(response),
    vercelRequestId: null,
    capture: null,
    reasoningEffort: null,
    mutate: body => rewriteErrorBodyIds(body, responseIds),
  });
}

/** The comment the gateway sends for upstream keep-alives. SSE parsers ignore comment lines. */
export const KEEP_ALIVE_COMMENT = ': KILO PROCESSING\n\n';

export const FIRST_BYTE_KEEP_ALIVE_INTERVAL_MS = 2_000;
const STREAM_PROGRESS_LOG_INTERVAL_MS = 30_000;

type FirstByteKeepAlive = {
  /** The rewrite writes its output here; the first write ends the keep-alive. */
  output: ReadableStreamDefaultController<string>;
  stop(): void;
};

/**
 * Sends a keep-alive comment at once and then every interval until the rewrite forwards its first
 * output. Next.js sends the response headers only with the first body chunk, and the Cloud Agent
 * runtime proxy (a Worker) notices that its own client closed only when it writes. Without these
 * bytes, a run the user stopped keeps its upstream request open until the model answers. Only for
 * the runtime proxy caller and a 2xx upstream answer: the status is final by then. The rewrite
 * writes whole events, so a comment between its writes is always at an event boundary. The caller
 * aborts `signal` when its stream closes or is cancelled, which stops the interval.
 */
export function startFirstByteKeepAlive(
  controller: ReadableStreamDefaultController<string>,
  options: { enabled: boolean | undefined; response: Response; signal: AbortSignal }
): FirstByteKeepAlive | null {
  const signal = options.signal;
  if (options.enabled !== true || !options.response.ok || signal.aborted) return null;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    signal.removeEventListener('abort', stop);
  };
  const send = () => {
    // Skip duplicate comments while the output queue is full. Backpressure can
    // clear once the client drains its queue, so keep the timer alive; actual
    // termination or cancellation arrives through stop(), the output wrapper, or
    // the required cancellation signal.
    const desiredSize = controller.desiredSize;
    if (desiredSize !== null && desiredSize <= 0) return;
    try {
      controller.enqueue(KEEP_ALIVE_COMMENT);
    } catch {
      // The client stream is already closed or cancelled.
      stop();
    }
  };
  const timer = setInterval(send, FIRST_BYTE_KEEP_ALIVE_INTERVAL_MS);
  signal.addEventListener('abort', stop, { once: true });
  send();
  const output: ReadableStreamDefaultController<string> = {
    get desiredSize() {
      return controller.desiredSize;
    },
    enqueue(chunk) {
      stop();
      controller.enqueue(chunk);
    },
    close() {
      stop();
      controller.close();
    },
    error(reason) {
      stop();
      controller.error(reason);
    },
  };
  return { output, stop };
}

type SseEventWriter = {
  send: (data: unknown, eventName?: string) => void;
  captureGenerationId: (id: string | undefined) => void;
};

function invokeCaptureHook(call: () => void): void {
  try {
    call();
  } catch {
    // Never let logging failures interrupt the response.
  }
}

export function rewriteSseStream({
  responseParams: {
    response,
    vercelRequestId,
    capture,
    reasoningEffort,
    keepAliveUntilFirstByte,
    streamObserver,
    usageTap,
  },
  headers,
  kind,
  acceptsDone,
  onEvent,
  makeReadError,
  readErrorEventName,
}: {
  responseParams: RewriteResponseParams;
  headers: Headers;
  kind: GatewayRequest['kind'];
  acceptsDone: boolean;
  /** Writes the event and returns its type if it ends the stream. */
  onEvent: (event: EventSourceMessage, writer: SseEventWriter, json: unknown) => string | undefined;
  makeReadError: (error: ResponseReadError, generationId: string | undefined) => object;
  readErrorEventName?: string;
}): NextResponse {
  // Capture raw upstream chunks during the rewrite, including on client cancellation,
  // but keep the captured body bounded so long streams cannot exhaust memory. Completed
  // blocks are capped in size so many tiny reads do not retain one entry per chunk.
  const capturedBlocks: string[] | null = capture ? [] : null;
  const captureDecoder = capture ? new TextDecoder() : null;
  let captureBlockParts: string[] = [];
  let captureBlockLength = 0;
  let capturedBytes = 0;
  let captureTruncated = false;
  let captureSettled = false;
  const keepAliveAbort = new AbortController();
  let cancelled = false;
  let finished = false;
  let keepAlive: FirstByteKeepAlive | null = null;
  let progressInterval: ReturnType<typeof setInterval> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let outputController: ReadableStreamDefaultController<string> | undefined;
  let writer: SseEventWriter | undefined;
  let parser: ReturnType<typeof createParser> | undefined;
  let terminalEvent: string | undefined;
  let generationId: string | undefined;
  let eventCount = 0;
  let bytesSinceEvent = 0;
  let pendingChunk: { value: Uint8Array; offset: number } | null = null;
  let pendingUpstreamRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  let pendingCR = false;
  let lineEmpty = true;
  let usageOnly = false;
  let usageSettled = false;
  let usageDrainStarted = false;
  let eventProcessingFailed = false;
  const decoder = new TextDecoder();

  const flushCaptureBlock = () => {
    if (!capturedBlocks || captureBlockParts.length === 0) return;
    capturedBlocks.push(captureBlockParts.join(''));
    captureBlockParts = [];
    captureBlockLength = 0;
  };
  const partialCapturedBody = () => {
    if (!capturedBlocks) return undefined;
    const partial = captureBlockParts.join('');
    if (capturedBlocks.length === 0) return partial === '' ? undefined : partial;
    return capturedBlocks.join('') + partial;
  };
  const settleReadError = (error: unknown) => {
    if (captureSettled) return;
    captureSettled = true;
    capture?.setReadError(error, partialCapturedBody());
  };
  const settleBody = (text: string) => {
    if (captureSettled) return;
    captureSettled = true;
    capture?.setBody(text);
  };
  const stopTimers = () => {
    keepAliveAbort.abort();
    keepAlive?.stop();
    if (progressInterval !== undefined) {
      clearInterval(progressInterval);
      progressInterval = undefined;
    }
  };
  const pushCapturedPiece = (text: string, bytes: number) => {
    if (!capturedBlocks) return;
    if (text !== '') {
      captureBlockParts.push(text);
      captureBlockLength += text.length;
    }
    capturedBytes += bytes;
    if (captureBlockLength >= CAPTURE_BLOCK_CHARS) flushCaptureBlock();
  };
  const captureUpstreamChunk = (raw: Uint8Array) => {
    if (!capturedBlocks || !captureDecoder || captureTruncated) return;
    let offset = 0;
    while (offset < raw.byteLength) {
      const remaining = MAX_CAPTURED_RESPONSE_BYTES - capturedBytes;
      if (remaining <= 0) {
        captureTruncated = true;
        invokeCaptureHook(() => capture?.onTruncated?.());
        return;
      }
      const end = Math.min(raw.byteLength, offset + SSE_PARSE_CHUNK_BYTES, offset + remaining);
      const slice = raw.subarray(offset, end);
      pushCapturedPiece(captureDecoder.decode(slice, { stream: true }), slice.byteLength);
      offset = end;
    }
  };
  const flushCapture = () => {
    if (!capturedBlocks || !captureDecoder) return;
    if (!captureTruncated) {
      const tail = captureDecoder.decode();
      if (tail !== '') pushCapturedPiece(tail, 0);
    }
    flushCaptureBlock();
  };
  const feedUpstream = (raw: Uint8Array) => {
    if (raw.byteLength === 0) return;
    bytesSinceEvent += raw.byteLength;
    if (bytesSinceEvent > MAX_BUFFERED_UPSTREAM_BYTES) throw new UpstreamResponseTooLargeError();
    parser?.feed(decoder.decode(raw, { stream: true }));
  };
  const settleUsage = (wasAborted: boolean, error?: unknown) => {
    if (usageSettled) return;
    usageSettled = true;
    usageTap?.finishStream(wasAborted, error);
  };
  const cancelReader = (
    current: ReadableStreamDefaultReader<Uint8Array> | undefined,
    reason?: unknown
  ) => {
    if (!current) return;
    // Start cancellation without waiting for it: cancelling a teed upstream can
    // remain pending until the other branch finishes, which must not hang the
    // client stream or keep the upstream lock held.
    try {
      void current.cancel(reason).catch(error => {
        errorExceptInTest('[rewriteModelResponse] failed to cancel upstream stream', error);
      });
    } catch (error) {
      errorExceptInTest('[rewriteModelResponse] failed to cancel upstream stream', error);
    }
  };
  const releaseReaderLock = (current: ReadableStreamDefaultReader<Uint8Array> | undefined) => {
    if (!current) return;
    try {
      current.releaseLock();
    } catch {
      // A read may still be settling after cancellation.
    }
  };
  const cancelUpstream = (reason?: unknown) => {
    cancelReader(reader, reason);
  };
  const releaseReader = () => {
    const current = reader;
    reader = undefined;
    releaseReaderLock(current);
  };
  const finishStream = (reachedEof: boolean, keepReaderForUsageDrain = false) => {
    if (finished) return;
    finished = true;
    pendingChunk = null;
    if (terminalEvent === '[DONE]') outputController?.enqueue('data: [DONE]\n\n');
    if (!reachedEof && !keepReaderForUsageDrain) cancelUpstream();
    // Close the client stream without waiting for a potentially teed upstream cancellation.
    outputController?.close();
    // The client stream is done, so stop its timers right away.
    stopTimers();
    flushCapture();
    if (capturedBlocks) settleBody(capturedBlocks.join(''));
    if (!keepReaderForUsageDrain) releaseReader();
  };
  const drainUsageOnly = async (initialTail: Uint8Array | undefined, resetParser: boolean) => {
    if (usageDrainStarted) return;
    usageDrainStarted = true;
    const drainReader = reader;
    const drainParser = parser;
    if (!drainReader || !drainParser || !usageTap) {
      settleUsage(true);
      releaseReader();
      return;
    }
    if (resetParser) {
      try {
        drainParser.reset({ consume: true });
      } catch {
        // Clearing a parser that stopped on a malformed event is best-effort.
      }
    }
    let drainPendingCR = pendingCR;
    pendingCR = false;
    usageOnly = true;
    let nextRead = pendingUpstreamRead;
    const feedDrainRaw = (raw: Uint8Array) => {
      for (let offset = 0; offset < raw.byteLength;) {
        const end = Math.min(offset + SSE_PARSE_CHUNK_BYTES, raw.byteLength);
        const slice = raw.subarray(offset, end);
        bytesSinceEvent += slice.byteLength;
        if (bytesSinceEvent > MAX_BUFFERED_UPSTREAM_BYTES) {
          throw new UpstreamResponseTooLargeError();
        }
        drainParser.feed(decoder.decode(slice, { stream: true }));
        offset = end;
      }
    };
    const feedDrain = (raw: Uint8Array) => {
      if (raw.byteLength === 0) return;
      let offset = 0;
      if (drainPendingCR) {
        if (raw[0] === SSE_LF) {
          feedDrainRaw(SSE_CRLF_BYTES);
          offset = 1;
        } else {
          feedDrainRaw(SSE_CR_BYTES);
        }
        drainPendingCR = false;
      }
      if (offset < raw.byteLength) feedDrainRaw(raw.subarray(offset));
    };
    let reachedEof = false;
    try {
      if (initialTail && initialTail.byteLength > 0) feedDrain(initialTail);
      while (true) {
        const readPromise = nextRead ?? drainReader.read();
        nextRead = null;
        const { done, value } = await readPromise;
        if (done) {
          reachedEof = true;
          break;
        }
        feedDrain(value);
      }
      if (drainPendingCR) feedDrainRaw(SSE_CR_BYTES);
      settleUsage(false);
    } catch (error) {
      if (!reachedEof) cancelReader(drainReader, error);
      settleUsage(true, error);
    } finally {
      if (reader === drainReader) releaseReader();
      else releaseReaderLock(drainReader);
    }
  };

  const stream = new ReadableStream<string>({
    start(streamController) {
      invokeCaptureHook(() => capture?.onSseStreamStart?.());
      const upstreamReader = response.body?.getReader();
      if (!upstreamReader) {
        streamController.close();
        capture?.setBody('');
        settleUsage(false);
        return;
      }
      reader = upstreamReader;
      try {
        keepAlive = startFirstByteKeepAlive(streamController, {
          enabled: keepAliveUntilFirstByte,
          response,
          signal: keepAliveAbort.signal,
        });
        outputController = keepAlive?.output ?? streamController;
        const controller = outputController;
        progressInterval = setInterval(() => {
          logExceptInTest('[rewriteModelResponse] stream progress', { eventCount });
        }, STREAM_PROGRESS_LOG_INTERVAL_MS);
        const streamWriter: SseEventWriter = {
          send(data, eventName) {
            if (cancelled || finished) return;
            const eventLine = eventName ? `event: ${eventName}\n` : '';
            controller.enqueue(`${eventLine}data: ${JSON.stringify(data)}\n\n`);
          },
          captureGenerationId(id) {
            if (generationId !== undefined || !id) return;
            generationId = id;
            capture?.setGenerationId(id);
            logExceptInTest('[rewriteModelResponse] received generation ID', {
              kind,
              generationId,
            });
          },
        };
        writer = streamWriter;
        parser = createParser({
          onEvent(event) {
            bytesSinceEvent = 0;
            if (usageOnly) {
              if (event.data === '[DONE]') {
                usageTap?.onStreamDone();
                return;
              }
              let json: unknown;
              try {
                json = JSON.parse(event.data);
              } catch (error) {
                usageTap?.onMalformedStreamEvent(error);
                return;
              }
              usageTap?.onStreamEvent(json);
              return;
            }
            if (terminalEvent !== undefined) return;
            eventCount += 1;
            try {
              if (acceptsDone && event.data === '[DONE]') {
                terminalEvent = '[DONE]';
                usageTap?.onStreamDone();
              } else {
                let json: unknown;
                try {
                  json = JSON.parse(event.data);
                } catch (error) {
                  try {
                    capture?.onSseParseError?.(error);
                  } catch {
                    // Never let logging failures interrupt the client stream.
                  }
                  usageTap?.onMalformedStreamEvent(error);
                  throw error;
                }
                // Usage accounting must see the upstream values before the rewrite mutates this object.
                usageTap?.onStreamEvent(json);
                try {
                  capture?.onSseEvent?.(json);
                } catch (error) {
                  try {
                    capture?.onSseParseError?.(error);
                  } catch {
                    // Never let logging failures interrupt the client stream.
                  }
                }
                terminalEvent = onEvent(event, streamWriter, json);
              }
              if (terminalEvent !== undefined) {
                logExceptInTest('[rewriteModelResponse] received terminal stream event', {
                  kind,
                  eventType: terminalEvent,
                  generationId: generationId ?? '<none>',
                  vercelRequestId: vercelRequestId ?? '<none>',
                });
              }
            } catch (error) {
              eventProcessingFailed = true;
              throw error;
            }
          },
          onComment() {
            if (!usageOnly && !cancelled && !finished && terminalEvent === undefined) {
              controller.enqueue(KEEP_ALIVE_COMMENT);
            }
          },
        });
      } catch (error) {
        stopTimers();
        reader = undefined;
        cancelReader(upstreamReader, error);
        releaseReaderLock(upstreamReader);
        throw error;
      }
    },
    async pull() {
      const currentReader = reader;
      const currentParser = parser;
      const controller = outputController;
      const currentWriter = writer;
      if (
        finished ||
        cancelled ||
        !currentReader ||
        !currentParser ||
        !controller ||
        !currentWriter
      ) {
        return;
      }
      const pauseForBackpressure = () => {
        // The usage tap is the only source of chat-completions accounting, so keep
        // draining upstream even when the client queue is full. Without a tap the
        // client's demand still pauses upstream reads to bound memory.
        if (usageTap) return false;
        const desiredSize = controller.desiredSize;
        return desiredSize !== null && desiredSize <= 0;
      };
      const processSlice = (chunk: { value: Uint8Array; offset: number }, end: number): number => {
        const value = chunk.value;
        let index = chunk.offset;
        if (pendingCR) {
          if (index >= end) {
            chunk.offset = index;
            return index;
          }
          const boundary = lineEmpty;
          pendingCR = false;
          lineEmpty = true;
          if (value[index] === SSE_LF) {
            index += 1;
            chunk.offset = index;
            feedUpstream(SSE_CRLF_BYTES);
          } else {
            chunk.offset = index;
            feedUpstream(SSE_CR_BYTES);
          }
          if (boundary && (terminalEvent !== undefined || cancelled || pauseForBackpressure())) {
            return index;
          }
          if (index >= end) return index;
        }

        let segmentStart = index;
        while (index < end) {
          if (cancelled) {
            chunk.offset = index;
            return index;
          }
          const byte = value[index];
          if (byte === SSE_CR) {
            if (index + 1 >= end) {
              if (index > segmentStart) {
                const segment = value.subarray(segmentStart, index);
                feedUpstream(segment);
              }
              pendingCR = true;
              chunk.offset = end;
              return end;
            }
            const terminatorLength = value[index + 1] === SSE_LF ? 2 : 1;
            const terminatorEnd = index + terminatorLength;
            if (lineEmpty) {
              const segment = value.subarray(segmentStart, terminatorEnd);
              chunk.offset = terminatorEnd;
              feedUpstream(segment);
              lineEmpty = true;
              index = terminatorEnd;
              segmentStart = terminatorEnd;
              if (terminalEvent !== undefined || cancelled || pauseForBackpressure()) {
                return index;
              }
              continue;
            }
            lineEmpty = true;
            index = terminatorEnd;
            continue;
          }
          if (byte === SSE_LF) {
            if (lineEmpty) {
              const segmentEnd = index + 1;
              const segment = value.subarray(segmentStart, segmentEnd);
              chunk.offset = segmentEnd;
              feedUpstream(segment);
              lineEmpty = true;
              index = segmentEnd;
              segmentStart = segmentEnd;
              if (terminalEvent !== undefined || cancelled || pauseForBackpressure()) {
                return index;
              }
              continue;
            }
            lineEmpty = true;
            index += 1;
            continue;
          }
          lineEmpty = false;
          index += 1;
        }
        if (index > segmentStart) {
          const segment = value.subarray(segmentStart, index);
          chunk.offset = index;
          feedUpstream(segment);
        } else {
          chunk.offset = index;
        }
        return index;
      };

      try {
        // Pause this branch when the client stops reading. With a usage tap attached,
        // keep reading upstream so client backpressure cannot delay or drop final usage;
        // the rewritten events queue for the client as it drains them. Tap timing therefore
        // follows upstream arrival rather than client demand, though setup before this
        // stream starts is still included in the first event's timestamp.
        while (
          terminalEvent === undefined &&
          !cancelled &&
          (usageTap || (controller.desiredSize !== null && controller.desiredSize > 0))
        ) {
          if (!pendingChunk || pendingChunk.offset >= pendingChunk.value.byteLength) {
            pendingChunk = null;
            const upstreamRead = currentReader.read();
            pendingUpstreamRead = upstreamRead;
            let readResult: ReadableStreamReadResult<Uint8Array>;
            try {
              readResult = await upstreamRead;
            } finally {
              if (pendingUpstreamRead === upstreamRead) pendingUpstreamRead = null;
            }
            const { done, value } = readResult;
            if (cancelled) return;
            if (done) {
              if (pendingCR) {
                feedUpstream(SSE_CR_BYTES);
                lineEmpty = true;
                pendingCR = false;
                // Resolve the parser's deferred trailing CR without capturing a fake byte.
                currentParser.feed('\n');
              }
              currentParser.reset({ consume: true });
              finishStream(true);
              settleUsage(false);
              return;
            }
            pendingChunk = { value, offset: 0 };
            // Capture the whole chunk once when it is read, in bounded slices, so
            // stopping at a terminal event never decodes an unbounded tail.
            captureUpstreamChunk(value);
          }
          const chunk = pendingChunk;
          const sliceEnd = Math.min(chunk.offset + SSE_PARSE_CHUNK_BYTES, chunk.value.byteLength);
          chunk.offset = processSlice(chunk, sliceEnd);
          if (cancelled) return;
          if (terminalEvent !== undefined) {
            // The chunk's tail was already captured when read; stop feeding the parser.
            const tail =
              chunk.offset < chunk.value.byteLength
                ? chunk.value.subarray(chunk.offset)
                : undefined;
            pendingChunk = null;
            if (usageTap) {
              finishStream(false, true);
              void drainUsageOnly(tail, false);
            } else {
              finishStream(false);
            }
            return;
          }
        }
      } catch (error) {
        if (cancelled) return;
        streamObserver?.onReadError();
        const responseReadError = getResponseReadError(error, vercelRequestId, reasoningEffort);
        if (!responseReadError) {
          settleReadError(error);
          stopTimers();
          const chunk = pendingChunk;
          const tail =
            chunk && chunk.offset < chunk.value.byteLength
              ? chunk.value.subarray(chunk.offset)
              : undefined;
          pendingChunk = null;
          if (usageTap && eventProcessingFailed) {
            void drainUsageOnly(tail, true);
            throw error;
          }
          if (usageTap) settleUsage(true, error);
          cancelUpstream(error);
          releaseReader();
          throw error;
        }

        errorExceptInTest('[rewriteModelResponse] emitting stream error event', {
          ...responseReadError,
          vercelRequestId: vercelRequestId ?? '<none>',
        });
        settleReadError(error);
        currentWriter.send(makeReadError(responseReadError, generationId), readErrorEventName);
        controller.close();
        if (usageTap) settleUsage(true, error);
        cancelUpstream(error);
        stopTimers();
        releaseReader();
      }
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      const current = reader;
      const chunk = pendingChunk;
      const tail =
        chunk && chunk.offset < chunk.value.byteLength
          ? chunk.value.subarray(chunk.offset)
          : undefined;
      pendingChunk = null;
      stopTimers();
      streamObserver?.onCancel();
      settleReadError(new Error('response stream was cancelled'));
      if (!current) return;
      if (usageTap) {
        if (!usageDrainStarted && !usageSettled) void drainUsageOnly(tail, false);
        return;
      }
      reader = undefined;
      cancelReader(current);
      releaseReaderLock(current);
    },
  });

  // The rewrite writes server-sent events whatever type the upstream declared.
  if (!/^text\/event-stream\s*(?:;|$)/i.test(headers.get('content-type') ?? '')) {
    headers.set('content-type', 'text/event-stream; charset=utf-8');
  }
  return new NextResponse(stream, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Replaces the upstream's cost fields with what Kilo bills, `costs` after `applyUsagePricing`:
 * custom pricing applied, and free, BYOK and subscription-funded requests at zero. Shared by every
 * endpoint whose response carries an OpenRouter-style `usage` object.
 */
function rewriteUsageCost(
  usage: ResponseUsage,
  costs: Pick<JustTheCostsUsageStats, 'cost_mUsd'>,
  context: ResponseUsageContext,
  upstreamInferenceCost?: number | null
) {
  if (upstreamInferenceCost != null) {
    usage.cost_details = { ...usage.cost_details, upstream_inference_cost: upstreamInferenceCost };
  }
  usage.cost = costs.cost_mUsd / 1_000_000;
  usage.is_byok = context.user_byok || isDelegatedBillingProvider(context.provider);
  delete usage.market_cost;
  delete usage.gateway_cost;
}

/**
 * Prices `usage` from its token counts and replaces its cost fields with what Kilo bills.
 * Vercel reports its cost in the provider metadata, which `preferVercelCost` allows when the usage
 * carries no cost of its own. Returns the computed costs.
 */
export function rewriteUsageFromTokens({
  usage,
  context,
  providerMetadata,
  tokens,
  preferVercelCost,
}: {
  usage: ResponseUsage;
  context: ResponseUsageContext;
  providerMetadata: VercelProviderMetaData | undefined;
  tokens: Pick<
    JustTheCostsUsageStats,
    'inputTokens' | 'outputTokens' | 'reasoningTokens' | 'cacheHitTokens' | 'cacheWriteTokens'
  >;
  preferVercelCost: boolean;
}): JustTheCostsUsageStats {
  const metadataQuote = vercelUsageQuote(providerMetadata?.gateway);
  const quote = computeUsageQuote(
    usage,
    context.provider,
    preferVercelCost ? metadataQuote : undefined
  );
  const costs = { ...quote.costs, ...tokens };
  const estimate = applyUsagePricing(costs, context);
  rewriteUsageCost(
    usage,
    costs,
    context,
    quote.upstreamInferenceCost_USD ??
      estimate ??
      usage.cost_details?.upstream_inference_cost ??
      metadataQuote?.upstreamInferenceCost_USD
  );
  return costs;
}

/**
 * Reuse the price calculated for accounting. This is not confirmation of a committed debit.
 */
export function rewriteBilledUsage(
  usage: ResponseUsage,
  billed: Pick<JustTheCostsUsageStats, 'cost_mUsd'>,
  context: ResponseUsageContext,
  providerMetadata: VercelProviderMetaData | undefined
) {
  rewriteUsageCost(
    usage,
    billed,
    context,
    usage.cost_details?.upstream_inference_cost ??
      vercelUsageQuote(providerMetadata?.gateway)?.upstreamInferenceCost_USD
  );
}

export function rewriteUsage(
  usage: ResponseUsage,
  context: ResponseUsageContext,
  providerMetadata?: VercelProviderMetaData,
  startUsage?: ResponseUsage
) {
  const isMessages = context.api_kind === 'messages';
  const isChat = context.api_kind === 'chat_completions';
  const cacheHitTokens = isChat
    ? (usage.prompt_tokens_details?.cached_tokens ?? 0)
    : isMessages
      ? (usage.cache_read_input_tokens ?? startUsage?.cache_read_input_tokens ?? 0)
      : (usage.input_tokens_details?.cached_tokens ?? 0);
  const cacheWriteTokens = isChat
    ? (usage.prompt_tokens_details?.cache_write_tokens ??
      usage.prompt_tokens_details?.cache_creation_input_tokens ??
      0)
    : isMessages
      ? (usage.cache_creation_input_tokens ?? startUsage?.cache_creation_input_tokens ?? 0)
      : (usage.input_tokens_details?.cache_write_tokens ?? 0);
  rewriteUsageFromTokens({
    usage,
    context,
    providerMetadata,
    tokens: {
      inputTokens: isChat
        ? (usage.prompt_tokens ?? 0)
        : isMessages
          ? (usage.input_tokens ?? startUsage?.input_tokens ?? 0) +
            cacheHitTokens +
            cacheWriteTokens
          : (usage.input_tokens ?? 0),
      outputTokens: isChat ? (usage.completion_tokens ?? 0) : (usage.output_tokens ?? 0),
      reasoningTokens: isChat
        ? usage.completion_tokens_details?.reasoning_tokens
        : isMessages
          ? (usage.output_tokens_details?.thinking_tokens ??
            startUsage?.output_tokens_details?.thinking_tokens)
          : usage.output_tokens_details?.reasoning_tokens,
      cacheHitTokens,
      cacheWriteTokens,
    },
    preferVercelCost: !isChat,
  });
  if (usage.prompt_tokens_details) {
    if (usage.prompt_tokens_details.cached_tokens === undefined) {
      usage.prompt_tokens_details.cached_tokens = 0; // OpenCode crashes if this is absent
    }
  }
  if (usage.completion_tokens_details) {
    if (usage.completion_tokens_details.reasoning_tokens === undefined) {
      usage.completion_tokens_details.reasoning_tokens = 0; // strict OpenRouter clients reject a details object that omits this
    }
  }
}
