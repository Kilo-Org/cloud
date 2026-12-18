import { NextResponse, type NextRequest, type NextResponse as NextResponseType } from 'next/server';
import type { z } from 'zod';
import type {
  GatewayGenerateContentRequest,
  GatewayMessagesRequest,
  GatewayRequest,
  GatewayResponsesRequest,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { generateContentMethod } from '@kilocode/web-shared/lib/ai-gateway/providers/chat-api-paths';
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
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';

/**
 * The gateway API a request path names. Gemini's `generateContent` names the model and the
 * streaming mode in the path rather than the body.
 */
export type LlmProxyPath =
  | { kind: 'chat_completions' | 'responses' | 'messages' }
  | { kind: 'generate_content'; model: string; stream: boolean };

const API_PREFIX = '/api/v1/';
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
  switch (url.pathname) {
    case '/api/v1/chat/completions':
      return { kind: 'chat_completions' };
    case '/api/v1/responses':
      return { kind: 'responses' };
    case '/api/v1/messages':
      return { kind: 'messages' };
  }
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
    // `x-kilo-session` is the fallback session id for clients that send no
    // `x-kilocode-taskid` (e.g. non-kilocode clients).
    sessionId: taskId ?? extractHeaderAndLimitLength(request, 'x-kilo-session'),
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
  };
}

function hasModelId(request: GatewayRequest): request is ValidatedGatewayRequest {
  return typeof request.body.model === 'string' && request.body.model.trim().length > 0;
}

function hasValidResponsesTool(tool: Record<string, unknown>): boolean {
  if (tool.type !== 'namespace') return true;
  if (!Array.isArray(tool.tools)) return false;
  return tool.tools.every(nested => isRecord(nested) && hasValidResponsesTool(nested));
}

function hasValidToolList(
  tools: unknown,
  kind: 'chat_completions' | 'messages' | 'responses'
): boolean {
  if (tools == null) return true;
  if (!Array.isArray(tools)) return false;
  for (const tool of tools) {
    if (!isRecord(tool)) return false;
    if (kind === 'chat_completions') {
      if (tool.type === 'function' && !isRecord(tool.function)) return false;
      if (tool.type === 'custom' && !isRecord(tool.custom)) return false;
    }
    if (kind === 'responses' && !hasValidResponsesTool(tool)) return false;
  }
  return true;
}

function hasValidToolCalls(toolCalls: unknown): boolean {
  if (toolCalls == null) return true;
  if (!Array.isArray(toolCalls)) return false;
  return toolCalls.every(call => {
    if (!isRecord(call)) return false;
    if (call.type === 'function' && !isRecord(call.function)) return false;
    if (call.type === 'custom' && !isRecord(call.custom)) return false;
    return true;
  });
}

function hasValidMessageContent(content: unknown, allowNull: boolean): boolean {
  if (allowNull && content == null) return true;
  return typeof content === 'string' || (Array.isArray(content) && content.every(isRecord));
}

function hasValidToolResultContent(content: unknown): boolean {
  return hasValidMessageContent(content, true);
}

function hasValidMessages(
  messages: readonly unknown[],
  kind: 'chat_completions' | 'messages'
): boolean {
  const allowNullContent = kind === 'chat_completions';
  for (const message of messages) {
    if (!isRecord(message) || !hasValidToolCalls(message.tool_calls)) return false;
    if (!hasValidMessageContent(message.content, allowNullContent)) return false;
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!isRecord(block)) return false;
        if (block.type === 'tool_result' && !hasValidToolResultContent(block.content)) {
          return false;
        }
      }
    }
  }
  return true;
}

function hasValidResponsesInput(input: readonly unknown[]): boolean {
  for (const item of input) {
    if (!isRecord(item) || !hasValidToolCalls(item.tool_calls)) return false;
    if (
      (item.type === undefined || item.type === null || item.type === 'message') &&
      'content' in item &&
      !hasValidMessageContent(item.content, false)
    ) {
      return false;
    }
    if (
      (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') &&
      !hasValidMessageContent(item.output, false)
    ) {
      return false;
    }
  }
  return true;
}

function parseBody(path: LlmProxyPath, bodyText: string): GatewayRequest {
  if (path.kind === 'chat_completions') {
    const body = JSON.parse(bodyText) as OpenRouterChatCompletionRequest;
    // Inject or merge stream_options.include_usage = true (only when streaming)
    if (body.stream) {
      body.stream_options = { ...(body.stream_options || {}), include_usage: true };
    }
    return { kind: 'chat_completions', body };
  }
  if (path.kind === 'messages') {
    return { kind: 'messages', body: JSON.parse(bodyText) as GatewayMessagesRequest };
  }
  if (path.kind === 'generate_content') {
    const body = normalizeGenerateContentBody(
      JSON.parse(bodyText)
    ) as GatewayGenerateContentRequest;
    // The path names them; a body that also names them would be ignored upstream.
    return {
      kind: 'generate_content',
      body: { ...body, model: path.model, stream: path.stream },
    };
  }
  return { kind: 'responses', body: JSON.parse(bodyText) as GatewayResponsesRequest };
}

/** Parses and validates the request body without I/O, so invalid requests fail before any work. */
export function parseLlmProxyRequest(
  path: LlmProxyPath,
  bodyText: string,
  ipAddress: string | undefined
): ParsedLlmProxyRequest {
  const reject = (response: NextResponseType<unknown>) => ({ ok: false, response }) as const;
  let request: GatewayRequest;
  try {
    request = parseBody(path, bodyText);
    // Usage accounting parses the response as SSE only when `stream` is exactly true.
    if (request.body.stream) {
      request.body.stream = true;
    }
  } catch (e) {
    return reject(malformedJsonResponse(e));
  }

  if (request.body.providerOptions !== undefined) {
    return reject(providerOptionsNotSupportedResponse());
  }

  if (!hasModelId(request)) return reject(modelDoesNotExistResponse());

  if (request.kind === 'chat_completions' || request.kind === 'messages') {
    if (
      !Array.isArray(request.body.messages) ||
      !hasValidMessages(request.body.messages, request.kind) ||
      !hasValidToolList(request.body.tools, request.kind)
    ) {
      return reject(invalidRequestResponse());
    }
  }

  if (request.kind === 'responses') {
    const { input } = request.body;
    if (input != null && typeof input !== 'string' && !Array.isArray(input)) {
      return reject(invalidRequestResponse());
    }
    if (Array.isArray(input) && !hasValidResponsesInput(input)) {
      return reject(invalidRequestResponse());
    }
    if (!hasValidToolList(request.body.tools, 'responses')) {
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
