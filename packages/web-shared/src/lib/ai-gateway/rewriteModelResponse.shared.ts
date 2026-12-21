import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { getReasoningEffortTimeoutSuggestion } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/request-helpers';
import { UpstreamTimeoutError } from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';
import {
  computeUsageQuote,
  vercelUsageQuote,
  getUpstreamBodyTermination,
  parseJson,
  type ReadResponseBody,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';
import {
  MAX_RESPONSE_BODY_BYTES,
  MAX_SSE_EVENT_BYTES,
  SSE_DECODE_CHUNK_BYTES,
  ResponseBodyTooLargeError,
  createSseFrameLimitState,
  findSseFrameLimitExceeded,
  utf8ByteLength,
} from '@kilocode/web-shared/lib/ai-gateway/response-limits';
import type {
  JustTheCostsUsageStats,
  MicrodollarUsageContext,
  VercelProviderMetaData,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { applyUsagePricing } from '@kilocode/web-shared/lib/ai-gateway/usage-cost';
import { isDelegatedBillingProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { withRequestId } from '@kilocode/web-shared/lib/ai-gateway/request-id';
import { isModelRewriteExempt } from '@kilocode/web-shared/lib/ai-gateway/model-rewrite-exempt';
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
};

export type ResponseUsageContext = Pick<
  MicrodollarUsageContext,
  'requested_model' | 'provider' | 'is_free' | 'user_byok' | 'api_kind' | 'pricing'
>;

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
  if (value.model !== undefined && !isModelRewriteExempt(context.requested_model)) {
    value.model = context.requested_model;
  }
  if (value.provider_metadata !== undefined || value.providerMetadata !== undefined) {
    delete value.provider_metadata;
    delete value.providerMetadata;
  }
  delete value.generationId;
}

type ResponseReadError = {
  errorType: 'timeout' | 'upstream_disconnect' | 'response_too_large';
  /** Already carries the request id suffix when one is available. */
  message: string;
};

export {
  MAX_RESPONSE_BODY_BYTES,
  MAX_SSE_EVENT_BYTES,
  SSE_DECODE_CHUNK_BYTES,
} from '@kilocode/web-shared/lib/ai-gateway/response-limits';
/** Upper bound on raw upstream text kept for request-log capture, in bytes. */
export const MAX_SSE_CAPTURE_BYTES = 1024 * 1024;

function responseTooLargeResponse(
  error: Error,
  headers: Headers,
  vercelRequestId: string | null | undefined
): NextResponse {
  const message = withRequestId(error.message, vercelRequestId);
  return NextResponse.json(
    {
      error: message,
      error_type: 'response_too_large',
      message,
    },
    { status: 502, headers }
  );
}

function uncompressedContentLength(response: Response): number | null {
  const encoding = response.headers.get('content-encoding');
  if (encoding && encoding.trim().toLowerCase() !== 'identity') return null;
  const length = response.headers.get('content-length');
  if (!length) return null;
  const parsed = Number(length);
  return Number.isFinite(parsed) ? parsed : null;
}

function getResponseReadError(
  error: unknown,
  vercelRequestId: string | null | undefined,
  reasoningEffort: string | null
): ResponseReadError | null {
  if (typeof error !== 'object' || error === null || !('name' in error)) {
    return null;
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
  reasoningEffort: string | null
): Promise<{ text: string } | { error: unknown; errorResponse: NextResponse }> {
  try {
    const contentLength = uncompressedContentLength(response);
    if (contentLength !== null && contentLength > MAX_RESPONSE_BODY_BYTES) {
      const error = new ResponseBodyTooLargeError(MAX_RESPONSE_BODY_BYTES);
      capture?.setReadError(error);
      // Cancelling one branch of a teed body waits for its sibling; discard without blocking.
      try {
        void response.body?.cancel().catch(() => undefined);
      } catch {
        // The body is being discarded anyway.
      }
      return { error, errorResponse: responseTooLargeResponse(error, headers, vercelRequestId) };
    }

    const reader = response.body?.getReader();
    if (!reader) return { text: '' };
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_RESPONSE_BODY_BYTES) {
          const error = new ResponseBodyTooLargeError(MAX_RESPONSE_BODY_BYTES);
          capture?.setReadError(error);
          // Cancelling one branch of a teed body waits for its sibling; discard without blocking.
          try {
            void reader.cancel().catch(() => undefined);
          } catch {
            // The body is being discarded anyway.
          }
          return {
            error,
            errorResponse: responseTooLargeResponse(error, headers, vercelRequestId),
          };
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return { text };
    } finally {
      reader.releaseLock();
    }
  } catch (error) {
    const errorResponse = responseReadErrorResponse(
      error,
      headers,
      vercelRequestId,
      reasoningEffort
    );
    if (!errorResponse) {
      // Settle the capture so the after() callback awaiting it does not hang
      // and the request is still logged (without a response body).
      capture?.setReadError(error);
      throw error;
    }
    capture?.setReadError(error);
    return { error, errorResponse };
  }
}

/**
 * The response for a body read that failed because the upstream disconnected or timed out or
 * exceeded the body byte limit, or null for any other read error.
 */
export function responseReadErrorResponse(
  error: unknown,
  headers: Headers,
  vercelRequestId: string | null | undefined,
  reasoningEffort: string | null
): NextResponse | null {
  if (error instanceof ResponseBodyTooLargeError) {
    return responseTooLargeResponse(error, headers, vercelRequestId);
  }
  const responseReadError = getResponseReadError(error, vercelRequestId, reasoningEffort);
  if (!responseReadError) return null;
  return NextResponse.json(
    {
      error: responseReadError.message,
      error_type: responseReadError.errorType,
      message: responseReadError.message,
    },
    { status: 503, headers }
  );
}

export type AccountingResponseSplit = {
  client: Response;
  accounting: Response;
  /** Stops feeding the client branch so accounting can finish consuming the upstream body. */
  abandonClient(): void;
  /** Stops feeding the accounting branch so the client response can be produced without it. */
  abandonAccounting(): void;
};

type SplitBranch = {
  stream: ReadableStream<Uint8Array>;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  pendingReads: number;
  cancelled: boolean;
  abandoned: boolean;
};

/**
 * Gives the client response and usage accounting separate bodies backed by one upstream reader.
 * Unlike `Response.clone()`, a branch pulls the copy only while both branches have a pending read,
 * so an eager accounting reader cannot fill the client branch's queue while the client is slow.
 */
export function splitResponseForAccounting(response: Response): AccountingResponseSplit {
  const body = response.body;
  if (!body) {
    return {
      client: response,
      accounting: response.clone(),
      abandonClient() {},
      abandonAccounting() {},
    };
  }

  const branches: SplitBranch[] = [];
  let reading = false;
  let sourceDone = false;
  let sourceReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const liveBranches = () => branches.filter(branch => !branch.cancelled && !branch.abandoned);

  const releaseLock = (current: ReadableStreamDefaultReader<Uint8Array>) => {
    try {
      current.releaseLock();
    } catch {
      // The reader was already released.
    }
  };

  const releaseSource = () => {
    const current = sourceReader;
    sourceReader = null;
    if (current) releaseLock(current);
  };

  const cancelSource = () => {
    if (sourceDone) return;
    sourceDone = true;
    const current = sourceReader;
    sourceReader = null;
    try {
      if (!current) {
        void body.cancel().catch(() => undefined);
        return;
      }
      // A teed branch's cancellation waits for its sibling; discard without blocking.
      void current.cancel().catch(() => undefined);
      releaseLock(current);
    } catch {
      // The body is being discarded anyway.
    }
  };

  const maybeCancelSource = () => {
    if (liveBranches().length > 0) return;
    cancelSource();
  };

  const closeBranch = (controller: ReadableStreamDefaultController<Uint8Array> | null) => {
    if (!controller) return;
    try {
      controller.close();
    } catch {
      // The stream is already closed, cancelled or errored.
    }
  };

  const pump = async () => {
    if (reading || sourceDone) return;
    const live = liveBranches();
    if (live.length === 0) {
      maybeCancelSource();
      return;
    }
    if (!live.every(branch => branch.pendingReads > 0)) return;
    reading = true;
    let result: ReadableStreamReadResult<Uint8Array>;
    try {
      sourceReader ??= body.getReader();
      result = await sourceReader.read();
    } catch (error) {
      reading = false;
      sourceDone = true;
      for (const branch of branches) {
        branch.pendingReads = 0;
        branch.abandoned = true;
        if (branch.cancelled) continue;
        try {
          branch.controller?.error(error);
        } catch {
          // The branch is already closed or cancelled.
        }
      }
      releaseSource();
      return;
    }
    reading = false;
    releaseSource();
    if (sourceDone) return;
    const currentLive = liveBranches();
    if (result.done) {
      sourceDone = true;
      for (const branch of branches) {
        branch.pendingReads = 0;
        branch.abandoned = true;
        if (branch.cancelled) continue;
        closeBranch(branch.controller);
      }
      return;
    }
    if (currentLive.length === 0) {
      cancelSource();
      return;
    }
    const chunk = result.value;
    for (const branch of currentLive) {
      branch.pendingReads = Math.max(0, branch.pendingReads - 1);
      try {
        branch.controller?.enqueue(chunk);
      } catch {
        branch.abandoned = true;
      }
    }
    void pump();
  };

  const makeBranch = (): SplitBranch => {
    const branch: SplitBranch = {
      stream: null as unknown as ReadableStream<Uint8Array>,
      controller: null,
      pendingReads: 0,
      cancelled: false,
      abandoned: false,
    };
    branch.stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          branch.controller = controller;
        },
        pull() {
          branch.pendingReads += 1;
          void pump();
        },
        cancel() {
          branch.cancelled = true;
          branch.pendingReads = 0;
          maybeCancelSource();
          void pump();
        },
      },
      { highWaterMark: 0 }
    );
    return branch;
  };

  const clientBranch = makeBranch();
  const accountingBranch = makeBranch();
  branches.push(clientBranch, accountingBranch);

  const abandon = (branch: SplitBranch) => {
    if (branch.abandoned || branch.cancelled) return;
    branch.abandoned = true;
    branch.pendingReads = 0;
    closeBranch(branch.controller);
    maybeCancelSource();
    void pump();
  };

  const makeResponse = (branch: SplitBranch) =>
    new Response(branch.stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });

  return {
    client: makeResponse(clientBranch),
    accounting: makeResponse(accountingBranch),
    abandonClient: () => abandon(clientBranch),
    abandonAccounting: () => abandon(accountingBranch),
  };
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
}: {
  response: Response;
  headers: Headers;
  vercelRequestId: string | null | undefined;
  capture: RequestLogCapture | null;
  reasoningEffort: string | null;
  mutate: (body: Body) => void;
}): Promise<NextResponse> {
  // Read the body text once to avoid "Response body object should not be
  // disturbed or locked" errors that occur when `.clone().json()` fails.
  const textResult = await readResponseText(
    response,
    headers,
    vercelRequestId,
    capture,
    reasoningEffort
  );
  if ('errorResponse' in textResult) {
    return textResult.errorResponse;
  }
  const { text } = textResult;
  // Notify before settling the capture, since hooks are ignored once it has settled.
  invokeCaptureHook(() => capture?.onJsonResponse?.(text));
  capture?.setBody(text);
  return rewriteJsonBody(
    { text, json: parseJson(text) },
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
 * writes whole events, so a comment between its writes is always at an event boundary.
 *
 * The returned `output` stops the timer on every write, close and error. A caller that closes or
 * cancels the underlying stream directly must pass `signal` so the timer stops without writing.
 */
export function startFirstByteKeepAlive(
  controller: ReadableStreamDefaultController<string>,
  options: { enabled: boolean | undefined; response: Response; signal?: AbortSignal }
): FirstByteKeepAlive | null {
  if (options.enabled !== true || !options.response.ok || options.signal?.aborted) return null;
  const stop = () => {
    clearInterval(timer);
    options.signal?.removeEventListener('abort', stop);
  };
  options.signal?.addEventListener('abort', stop, { once: true });
  const send = () => {
    const desiredSize = controller.desiredSize;
    if (desiredSize === null || options.signal?.aborted) {
      // The client stream is errored or cancelled.
      stop();
      return;
    }
    if (desiredSize <= 0) return;
    try {
      controller.enqueue(KEEP_ALIVE_COMMENT);
    } catch {
      // The client stream is already closed or cancelled.
      stop();
    }
  };
  const timer = setInterval(send, FIRST_BYTE_KEEP_ALIVE_INTERVAL_MS);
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
  // Capture raw upstream chunks during the rewrite, including on client cancellation.
  const capturedParts: string[] | null = capture ? [] : null;
  const capturedSegments: string[] | null = capture ? [] : null;
  let capturedBytes = 0;
  let captureFull = false;
  const CAPTURE_PARTS_BATCH = 1024;
  const appendCapture = (chunk: string) => {
    if (!capturedParts || !capturedSegments || chunk.length === 0 || captureFull) return;
    const remaining = MAX_SSE_CAPTURE_BYTES - capturedBytes;
    if (remaining <= 0) {
      captureFull = true;
      return;
    }
    let bytes = 0;
    let end = 0;
    while (end < chunk.length) {
      const code = chunk.charCodeAt(end);
      let size = utf8ByteLength(code);
      let units = 1;
      if (code >= 0xd800 && code <= 0xdbff && end + 1 < chunk.length) {
        const next = chunk.charCodeAt(end + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          size = 4;
          units = 2;
        }
      }
      if (bytes + size > remaining) break;
      bytes += size;
      end += units;
    }
    // Stop capturing for good once the next character does not fit, so later chunks
    // cannot be appended after the gap and splice together unrelated stream text.
    if (end < chunk.length) captureFull = true;
    if (end === 0) return;
    capturedParts.push(end === chunk.length ? chunk : chunk.slice(0, end));
    capturedBytes += bytes;
    // Keep the buffered piece count bounded for upstreams that emit tiny chunks.
    if (capturedParts.length >= CAPTURE_PARTS_BATCH) {
      capturedSegments.push(capturedParts.join(''));
      capturedParts.length = 0;
    }
  };
  const capturedText = (): string => {
    if (!capturedParts || !capturedSegments) return '';
    if (capturedParts.length > 0) {
      capturedSegments.push(capturedParts.join(''));
      capturedParts.length = 0;
    }
    return capturedSegments.join('');
  };
  let readErrorSettled = false;
  const settleReadError = (error: unknown) => {
    if (readErrorSettled) return;
    readErrorSettled = true;
    const partialBody = capturedParts ? capturedText() : undefined;
    capture?.setReadError(
      error,
      partialBody !== undefined && partialBody.length > 0 ? partialBody : undefined
    );
  };
  let keepAlive: FirstByteKeepAlive | null = null;
  let progressInterval: ReturnType<typeof setInterval> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let outputController: ReadableStreamDefaultController<string> | null = null;
  let writer: SseEventWriter | null = null;
  let parser: ReturnType<typeof createParser> | null = null;
  let terminalEvent: string | undefined;
  let generationId: string | undefined;
  let eventCount = 0;
  let finished = false;
  let cancelled = false;
  let pendingChunk: Uint8Array | null = null;
  let pendingOffset = 0;
  const decoder = new TextDecoder();
  const frameLimits = createSseFrameLimitState();

  const stopTimers = () => {
    keepAlive?.stop();
    if (progressInterval !== undefined) {
      clearInterval(progressInterval);
      progressInterval = undefined;
    }
  };

  const takeReader = () => {
    const current = reader;
    reader = null;
    return current;
  };

  const releaseReaderLock = (current: ReadableStreamDefaultReader<Uint8Array> | null) => {
    if (!current) return;
    try {
      current.releaseLock();
    } catch {
      // The reader was already released.
    }
  };

  const cancelReaderInBackground = (
    current: ReadableStreamDefaultReader<Uint8Array> | null,
    message: string
  ) => {
    if (!current) return;
    try {
      // A teed branch's cancellation waits for its sibling; do not block the client stream on it.
      void current.cancel().catch(error => errorExceptInTest(message, error));
    } catch (error) {
      errorExceptInTest(message, error);
    }
  };

  /** Returns false when a line or event frame exceeds MAX_SSE_EVENT_BYTES. */
  const feedText = (text: string): boolean => {
    const currentParser = parser;
    if (!currentParser) return true;
    const limitIndex = findSseFrameLimitExceeded(frameLimits, text);
    if (limitIndex !== -1) {
      if (limitIndex > 0) currentParser.feed(text.slice(0, limitIndex));
      return false;
    }
    currentParser.feed(text);
    return true;
  };

  const finishSuccess = (reachedEof: boolean) => {
    if (finished) return;
    finished = true;
    const current = takeReader();
    try {
      if (terminalEvent === '[DONE]') outputController?.enqueue('data: [DONE]\n\n');
    } finally {
      stopTimers();
      if (!reachedEof) {
        cancelReaderInBackground(
          current,
          '[rewriteModelResponse] failed to cancel terminal upstream stream'
        );
      }
      try {
        if (capturedParts) {
          appendCapture(decoder.decode());
          capture?.setBody(capturedText());
        }
      } finally {
        try {
          outputController?.close();
        } catch {
          // The client stream is already closed or errored.
        } finally {
          releaseReaderLock(current);
        }
      }
    }
  };

  const finishTooLarge = () => {
    if (finished) return;
    finished = true;
    const current = takeReader();
    const error = new Error(
      `The upstream response event exceeded the gateway's ${MAX_SSE_EVENT_BYTES}-byte limit.`
    );
    const responseReadError: ResponseReadError = {
      errorType: 'response_too_large',
      message: withRequestId(error.message, vercelRequestId),
    };
    cancelReaderInBackground(
      current,
      '[rewriteModelResponse] failed to cancel oversized upstream stream'
    );
    let failure: unknown;
    let failed = false;
    try {
      settleReadError(error);
      streamObserver?.onReadError();
      errorExceptInTest('[rewriteModelResponse] emitting stream error event', {
        ...responseReadError,
        vercelRequestId: vercelRequestId ?? '<none>',
      });
      try {
        writer?.send(makeReadError(responseReadError, generationId), readErrorEventName);
      } catch (sendError) {
        failure = sendError;
        failed = true;
      }
    } catch (callbackError) {
      failure = callbackError;
      failed = true;
    } finally {
      try {
        stopTimers();
      } finally {
        try {
          if (failed) outputController?.error(failure);
          else outputController?.close();
        } catch {
          // The client stream is already closed or errored.
        } finally {
          releaseReaderLock(current);
        }
      }
    }
    if (failed) throw failure;
  };

  const handlePullError = (error: unknown) => {
    if (cancelled || finished) return;
    const current = takeReader();
    const responseReadError = getResponseReadError(error, vercelRequestId, reasoningEffort);
    if (!responseReadError) {
      finished = true;
      try {
        settleReadError(error);
        streamObserver?.onReadError();
      } finally {
        stopTimers();
        cancelReaderInBackground(
          current,
          '[rewriteModelResponse] failed to cancel upstream stream after pull error'
        );
        releaseReaderLock(current);
      }
      throw error;
    }

    finished = true;
    let failure: unknown;
    let failed = false;
    try {
      settleReadError(error);
      streamObserver?.onReadError();
      errorExceptInTest('[rewriteModelResponse] emitting stream error event', {
        ...responseReadError,
        vercelRequestId: vercelRequestId ?? '<none>',
      });
      try {
        writer?.send(makeReadError(responseReadError, generationId), readErrorEventName);
      } catch (sendError) {
        failure = sendError;
        failed = true;
      }
    } catch (callbackError) {
      failure = callbackError;
      failed = true;
    } finally {
      try {
        stopTimers();
      } finally {
        try {
          if (failed) outputController?.error(failure);
          else outputController?.close();
        } catch {
          // The client stream is already closed or errored.
        } finally {
          releaseReaderLock(current);
        }
      }
    }
    if (failed) throw failure;
  };

  const stream = new ReadableStream<string>({
    start(streamController) {
      invokeCaptureHook(() => capture?.onSseStreamStart?.());
      const bodyReader = response.body?.getReader();
      if (!bodyReader) {
        finished = true;
        streamController.close();
        capture?.setBody('');
        return;
      }
      reader = bodyReader;
      keepAlive = startFirstByteKeepAlive(streamController, {
        enabled: keepAliveUntilFirstByte,
        response,
      });
      const output = keepAlive?.output ?? streamController;
      outputController = output;
      progressInterval = setInterval(() => {
        logExceptInTest('[rewriteModelResponse] stream progress', { eventCount });
      }, STREAM_PROGRESS_LOG_INTERVAL_MS);
      const streamWriter: SseEventWriter = {
        send(data, eventName) {
          const eventLine = eventName ? `event: ${eventName}\n` : '';
          output.enqueue(`${eventLine}data: ${JSON.stringify(data)}\n\n`);
        },
        captureGenerationId(id) {
          if (generationId !== undefined || !id) return;
          generationId = id;
          capture?.setGenerationId(id);
          logExceptInTest('[rewriteModelResponse] received generation ID', { kind, generationId });
        },
      };
      writer = streamWriter;
      parser = createParser({
        onEvent(event) {
          if (terminalEvent !== undefined) return;
          eventCount += 1;
          if (acceptsDone && event.data === '[DONE]') {
            terminalEvent = '[DONE]';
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
              throw error;
            }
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
        },
        onComment() {
          if (terminalEvent === undefined && (output.desiredSize ?? 0) > 0) {
            output.enqueue(KEEP_ALIVE_COMMENT);
          }
        },
      });
    },
    async pull(streamController) {
      if (finished || cancelled || !reader || !parser || !outputController) return;
      if ((streamController.desiredSize ?? 0) <= 0) return;
      const currentReader = reader;
      const currentParser = parser;
      try {
        while (!finished && !cancelled && (streamController.desiredSize ?? 0) > 0) {
          let chunk = pendingChunk;
          if (!chunk || pendingOffset >= chunk.length) {
            const { done, value } = await currentReader.read();
            if (cancelled || finished) return;
            if (done) {
              currentParser.reset({ consume: true });
              finishSuccess(true);
              return;
            }
            chunk = value;
            pendingChunk = value;
            pendingOffset = 0;
          }
          const end = Math.min(pendingOffset + SSE_DECODE_CHUNK_BYTES, chunk.length);
          const slice = chunk.subarray(pendingOffset, end);
          pendingOffset = end;
          if (pendingOffset >= chunk.length) {
            pendingChunk = null;
            pendingOffset = 0;
          }
          const text = decoder.decode(slice, { stream: true });
          appendCapture(text);
          if (text.length > 0 && !feedText(text)) {
            finishTooLarge();
            return;
          }
          if (terminalEvent !== undefined) {
            finishSuccess(false);
            return;
          }
        }
      } catch (error) {
        handlePullError(error);
      }
    },
    async cancel() {
      cancelled = true;
      finished = true;
      const current = takeReader();
      stopTimers();
      try {
        streamObserver?.onCancel();
      } finally {
        try {
          settleReadError(new Error('response stream was cancelled'));
        } finally {
          cancelReaderInBackground(
            current,
            '[rewriteModelResponse] failed to cancel upstream stream'
          );
          releaseReaderLock(current);
        }
      }
    },
  });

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
 * Replaces the cost fields of `usage` with the cost the ledger already billed for it, so the
 * response and the ledger row cannot disagree.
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
