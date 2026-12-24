import { NextResponse, type NextRequest, type NextResponse as NextResponseType } from 'next/server';
import { parseTraceContext } from '@kilocode/ai-gateway-secure-proxy-contracts';
import type { z } from 'zod';
import type {
  GatewayGenerateContentRequest,
  GatewayMessagesRequest,
  GatewayRequest,
  GatewayResponsesRequest,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { generateContentMethod } from '@kilocode/web-shared/lib/ai-gateway/providers/chat-api-paths';
import { isWellFormedModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  isValidGenerateContentBody,
  normalizeGenerateContentBody,
} from '@kilocode/web-shared/lib/ai-gateway/generate-content-body';
import {
  providerPreferencesSchema,
  type providerPrivacySchema,
} from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import {
  invalidGenerateContentBodyResponse,
  invalidRequestResponse,
  malformedJsonResponse,
  providerOptionsNotSupportedResponse,
  storeAndPreviousResponseIdIsNotSupported,
  cachedContentIsNotSupported,
} from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { modelDoesNotExistResponse } from '@kilocode/web-shared/lib/ai-gateway/model-routing-responses';
import {
  extractHeaderAndLimitLength,
  extractParentSessionId,
} from '@kilocode/web-shared/lib/ai-gateway/request-headers';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';

/**
 * The gateway API a request path names. Gemini's `generateContent` names the model and the
 * streaming mode in the path rather than the body.
 */
export type LlmProxyPath =
  | { kind: 'chat_completions' | 'responses' | 'messages' }
  | { kind: 'generate_content'; model: string; stream: boolean };

const API_PREFIX = '/api/v1/';

/** Canonical paths for the fixed gateway proxy API routes. */
export const LLM_PROXY_API_PATHS = {
  chat_completions: `${API_PREFIX}chat/completions`,
  responses: `${API_PREFIX}responses`,
  messages: `${API_PREFIX}messages`,
} as const;

type FixedLlmProxyKind = keyof typeof LLM_PROXY_API_PATHS;

const FIXED_LLM_PROXY_PATHS = new Map<string, FixedLlmProxyKind>(
  Object.entries(LLM_PROXY_API_PATHS).map(([kind, path]) => [path, kind as FixedLlmProxyKind])
);

// Google's SDKs call `<base URL>/<apiVersion>/models/<model>:generateContent` and default the API
// version to `v1beta`, so Gemini requests are also served under that prefix.
const GENERATE_CONTENT_PREFIXES = [API_PREFIX, '/api/v1beta/'];
// A model id never starts with an API version segment (`v1`, `v1beta`, `v1alpha`, `v2beta1`, ...).
// One that does names a base URL that already carries the version, so the SDK's own version
// segment followed it.
const API_VERSION_SEGMENT = /^v\d+(?:alpha|beta)?\d*$/i;
// The method follows the last colon, so model ids such as `vendor/model:free` keep theirs.
const GENERATE_CONTENT_PATH = /^(?:models\/)?(.+):(generateContent|streamGenerateContent)$/;

/**
 * The gateway API of a request URL, or null for any other path. Gemini clients call
 * `<base URL>/models/<model>:generateContent`, or `<base URL>/<model>:generateContent` for a model id
 * with a slash, which the AI SDK's Google provider sends without the `models/` prefix. Google's own
 * SDKs insert an API version, `v1beta` by default, which is served under `/api/v1beta/` like the
 * `/api/v1/` paths; a path whose model starts with a version segment (`/api/v1/v1beta/models/x`) is
 * refused rather than read as a model. A streamed request must ask for server-sent events
 * (`?alt=sse`), the only stream format the gateway reads.
 */
export function parseLlmProxyPath(url: URL): LlmProxyPath | null {
  const fixedKind = FIXED_LLM_PROXY_PATHS.get(url.pathname);
  if (fixedKind) return { kind: fixedKind };
  const prefix = GENERATE_CONTENT_PREFIXES.find(candidate => url.pathname.startsWith(candidate));
  if (!prefix) return null;
  const match = GENERATE_CONTENT_PATH.exec(url.pathname.slice(prefix.length));
  if (!match) return null;
  const stream = match[2] === generateContentMethod(true);
  if (stream && url.searchParams.get('alt') !== 'sse') return null;
  let model: string;
  try {
    model = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  // The request trims the model and routing lowercases it, so test the id as those will see it.
  const [firstSegment, ...rest] = model.trim().replace(/^\/+/, '').split('/');
  if (rest.length > 0 && API_VERSION_SEGMENT.test(firstSegment)) return null;
  return { kind: 'generate_content', model, stream };
}

export type ValidatedGatewayRequest = GatewayRequest & { body: { model: string } };

type ParsedLlmProxyRequest =
  | {
      ok: true;
      request: ValidatedGatewayRequest;
      requestPrivacy: z.infer<typeof providerPrivacySchema> | undefined;
      ipAddress: string;
    }
  | { ok: false; response: NextResponseType<unknown> };

export type LlmProxyRequestHeaders = ReturnType<typeof readLlmProxyHeaders>;

export function readLlmProxyHeaders(request: NextRequest) {
  const taskId = extractHeaderAndLimitLength(request, 'x-kilocode-taskid');
  return {
    mode: extractHeaderAndLimitLength(request, 'x-kilocode-mode'),
    taskId,
    // Fallback session ids for 3rd-party clients that send no `x-kilocode-taskid`
    // (e.g. Kilo SDKs, Vercel/OpenAI SDKs, Claude Code, omp, pi, opencode).
    sessionId:
      taskId ??
      extractHeaderAndLimitLength(request, 'x-kilo-session') ??
      extractHeaderAndLimitLength(request, 'x-session-id') ??
      extractHeaderAndLimitLength(request, 'x-session-affinity') ??
      extractHeaderAndLimitLength(request, 'x-claude-code-session-id'),
    parentSessionId: extractParentSessionId(request),
    // Per-message id from the kilocode client. Joinable to PostHog
    // `Feedback Submitted.parentMessageID`.
    clientRequestId: extractHeaderAndLimitLength(request, 'x-kilo-request'),
    machineId: extractHeaderAndLimitLength(request, 'x-kilocode-machineid'),
    userAgent: extractHeaderAndLimitLength(request, 'user-agent'),
    // Vercel's per-invocation request id. Logged on the disconnect and upstream
    // failure paths so a client disconnect can be correlated with the upstream
    // error it causes, and with the platform logs for the same invocation.
    vercelRequestId: extractHeaderAndLimitLength(request, 'x-vercel-id'),
    traceContext: parseTraceContext(request.headers),
  };
}

function hasModelId(request: GatewayRequest): request is ValidatedGatewayRequest {
  return typeof request.body.model === 'string' && isWellFormedModelId(request.body.model.trim());
}

function normalizeGatewayBody(path: LlmProxyPath, rawBody: unknown): GatewayRequest {
  if (path.kind === 'chat_completions') {
    const body = rawBody as OpenRouterChatCompletionRequest;
    // Inject or merge stream_options.include_usage = true (only when streaming)
    if (body.stream) {
      body.stream_options = { ...(body.stream_options || {}), include_usage: true };
    }
    return { kind: 'chat_completions', body };
  }
  if (path.kind === 'messages') {
    return { kind: 'messages', body: rawBody as GatewayMessagesRequest };
  }
  if (path.kind === 'generate_content') {
    const body = normalizeGenerateContentBody(rawBody) as GatewayGenerateContentRequest;
    // The path names them; a body that also names them would be ignored upstream.
    return {
      kind: 'generate_content',
      body: { ...body, model: path.model, stream: path.stream },
    };
  }
  return { kind: 'responses', body: rawBody as GatewayResponsesRequest };
}

function parseGatewayBody(path: LlmProxyPath, bodyText: string): GatewayRequest {
  const request = normalizeGatewayBody(path, JSON.parse(bodyText));
  // Usage accounting parses the response as SSE only when `stream` is exactly true.
  if (request.body.stream) {
    request.body.stream = true;
  }
  return request;
}

function parseGatewayBodyValue(path: LlmProxyPath, rawBody: unknown): GatewayRequest {
  const request = normalizeGatewayBody(path, rawBody);
  // Usage accounting parses the response as SSE only when `stream` is exactly true.
  if (request.body.stream) {
    request.body.stream = true;
  }
  return request;
}

function validateLlmProxyRequest(
  request: GatewayRequest,
  ipAddress: string | undefined
): ParsedLlmProxyRequest {
  const reject = (response: NextResponseType<unknown>) => ({ ok: false, response }) as const;

  if (request.body.providerOptions !== undefined) {
    return reject(providerOptionsNotSupportedResponse());
  }

  if (!hasModelId(request)) return reject(modelDoesNotExistResponse());

  if (
    (request.kind === 'chat_completions' || request.kind === 'messages') &&
    !Array.isArray(request.body.messages)
  ) {
    return reject(invalidRequestResponse());
  }

  if (request.kind === 'responses') {
    const { input } = request.body;
    if (input != null && typeof input !== 'string' && !Array.isArray(input)) {
      return reject(invalidRequestResponse());
    }
  }

  if (request.kind === 'generate_content' && !isValidGenerateContentBody(request.body)) {
    return reject(invalidGenerateContentBodyResponse());
  }

  const requestPrivacy = providerPreferencesSchema.optional().safeParse(request.body.provider);
  if (!requestPrivacy.success) return reject(invalidRequestResponse());

  if (!ipAddress) {
    return reject(
      NextResponse.json(
        { error: 'Unable to determine client IP', error_type: ProxyErrorType.missing_client_ip },
        { status: 400 }
      )
    );
  }

  if (request.kind === 'responses' && (request.body.store || request.body.previous_response_id)) {
    return reject(storeAndPreviousResponseIdIsNotSupported());
  }

  // A cached prompt is stored upstream, out of reach of the guardrails and the prompt accounting.
  if (request.kind === 'generate_content' && request.body.cachedContent !== undefined) {
    return reject(cachedContentIsNotSupported());
  }

  // Canonicalize once so routing, policy, and the upstream request all see the same id.
  request.body.model = request.body.model.trim();
  return { ok: true, request, requestPrivacy: requestPrivacy.data, ipAddress };
}

/** Parses and validates the request body without I/O, so invalid requests fail before any work. */
export function parseLlmProxyRequest(
  path: LlmProxyPath,
  bodyText: string,
  ipAddress: string | undefined
): ParsedLlmProxyRequest {
  let request: GatewayRequest;
  try {
    request = parseGatewayBody(path, bodyText);
  } catch (e) {
    return { ok: false, response: malformedJsonResponse(e) };
  }
  return validateLlmProxyRequest(request, ipAddress);
}

/** Normalizes and validates an already-parsed request body identically to `parseLlmProxyRequest`. */
export function parseLlmProxyRequestBody(
  path: LlmProxyPath,
  rawBody: unknown,
  ipAddress: string | undefined
): ParsedLlmProxyRequest {
  let request: GatewayRequest;
  try {
    request = parseGatewayBodyValue(path, rawBody);
  } catch (e) {
    return { ok: false, response: malformedJsonResponse(e) };
  }
  return validateLlmProxyRequest(request, ipAddress);
}

const FAILOVER_OVERRIDE_KEYS = [
  'model',
  'provider',
  'thinking',
  'generationConfig',
  'reasoning',
  'reasoning_effort',
  'output_config',
  'text',
  'verbosity',
] as const;

function cloneOverrideValue(value: unknown): unknown {
  return typeof value === 'object' && value !== null ? structuredClone(value) : value;
}

/**
 * Builds a lazy factory for fresh copies of a validated request as it stands after pre-failover
 * normalization, model resolution, and provider policy, which only rewrite these top-level fields.
 * Re-parsing the raw body happens only when a failover attempt actually needs a copy. When the
 * caller already parsed the body, it is snapshotted eagerly because provider transforms mutate
 * the live request in place during the first attempt.
 */
export function createFailoverRequestCloner(
  path: LlmProxyPath,
  bodyText: string,
  request: ValidatedGatewayRequest
): () => GatewayRequest;
export function createFailoverRequestCloner(
  path: LlmProxyPath,
  bodyText: undefined,
  request: ValidatedGatewayRequest,
  parsedBody: NonNullable<unknown> | null
): () => GatewayRequest;
export function createFailoverRequestCloner(
  path: LlmProxyPath,
  bodyText: string | undefined,
  request: ValidatedGatewayRequest,
  parsedBody?: NonNullable<unknown> | null
): () => GatewayRequest {
  const source = request.body as unknown as Record<string, unknown>;
  const overrides: Record<string, unknown> = {};
  for (const key of FAILOVER_OVERRIDE_KEYS) {
    if (Object.hasOwn(source, key)) overrides[key] = cloneOverrideValue(source[key]);
  }
  const parsedSnapshot = bodyText === undefined ? structuredClone(parsedBody) : undefined;
  return () => {
    const clone =
      bodyText === undefined
        ? parseGatewayBodyValue(path, structuredClone(parsedSnapshot))
        : parseGatewayBody(path, bodyText);
    const body = clone.body as unknown as Record<string, unknown>;
    for (const key of FAILOVER_OVERRIDE_KEYS) {
      if (Object.hasOwn(overrides, key)) {
        body[key] = cloneOverrideValue(overrides[key]);
      } else {
        delete body[key];
      }
    }
    return clone;
  };
}
