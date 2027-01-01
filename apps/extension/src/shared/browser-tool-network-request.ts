import { z } from 'zod';
import type { NetworkRequestPart } from './browser-agent-checks';
import type { BrowserNetworkRequest } from './browser-tool-session';
import {
  redactSensitiveBody,
  redactSensitiveHeaders,
  redactSensitiveUrl,
  renderResponseBody,
} from './browser-tool-redaction';

/** Characters of `browser_network_request` `response-body` output. */
export const MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH = 20_000;

const responseBodySchema = z.object({
  base64Encoded: z.boolean().optional(),
  body: z.string().optional(),
});

interface NetworkRequestSender {
  readonly send: (
    method: string,
    params?: Record<string, unknown>
  ) => Promise<Record<string, unknown> | undefined>;
}

/**
 * The status rendered in the numbered request list: an empty string while the
 * request is still pending, ` failed: ...` when it failed, otherwise the
 * status code and reason phrase.
 */
const formatLoadStatus = (request: BrowserNetworkRequest): string => {
  if (request.failure !== undefined) {
    return ` failed: ${request.failure}`;
  }

  if (request.status === undefined) {
    return '';
  }

  return ` ${String(request.status)}${request.statusText === undefined ? '' : ` ${request.statusText}`}`;
};

/** The same status for one request's detail view, where "pending" is spelled out. */
const formatDetailStatus = (request: BrowserNetworkRequest): string => {
  if (request.failure !== undefined) {
    return `failed: ${request.failure}`;
  }

  if (request.status === undefined) {
    return '(pending)';
  }

  return `${String(request.status)}${request.statusText === undefined ? '' : ` ${request.statusText}`}`;
};

export const formatNetworkRequestLine = (
  request: BrowserNetworkRequest,
  position: number
): string => {
  const method = request.method ?? 'GET';
  const type = request.resourceType === undefined ? '' : ` [${request.resourceType}]`;
  const status = formatLoadStatus(request);
  const mime = request.mimeType === undefined ? '' : ` (${request.mimeType})`;

  return `${String(position)}. ${method} ${redactSensitiveUrl(request.url)}${type}${status}${mime}`;
};

const formatHeaders = (headers: Readonly<Record<string, string>> | undefined): string => {
  const redacted = redactSensitiveHeaders(headers);

  if (redacted === undefined) {
    return '(none)';
  }

  const entries = Object.entries(redacted);

  return entries.length === 0
    ? '(none)'
    : entries.map(([name, value]) => `  ${name}: ${value}`).join('\n');
};

export const positionOf = (
  request: BrowserNetworkRequest,
  requests: readonly BrowserNetworkRequest[]
): number => {
  const index = requests.findIndex(candidate => candidate.requestId === request.requestId);

  return index === -1 ? 0 : index + 1;
};

// eslint-disable-next-line max-params -- the four positional values keep every call site's intent obvious
export const requestPartText = async (
  session: NetworkRequestSender,
  request: BrowserNetworkRequest,
  part: NetworkRequestPart,
  position: number
): Promise<string> => {
  if (part === 'request-headers') {
    return formatHeaders(request.requestHeaders);
  }

  if (part === 'request-body') {
    if (request.postData === undefined || request.postData === '') {
      return '(none)';
    }

    return redactSensitiveBody(request.postData) ?? request.postData;
  }

  if (part === 'response-headers') {
    return formatHeaders(request.responseHeaders);
  }

  const parsed = responseBodySchema.safeParse(
    await session.send('Network.getResponseBody', { requestId: request.requestId })
  );
  const body = parsed.success ? parsed.data.body : undefined;

  if (body === undefined) {
    throw new Error(`The response body for request #${String(position)} is not available.`);
  }

  const text = renderResponseBody(body, parsed.success && parsed.data.base64Encoded === true);

  return text.length > MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH
    ? `${text.slice(0, MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH)}... (body truncated)`
    : text;
};

export const formatRequestDetails = (request: BrowserNetworkRequest, position: number): string => {
  const status = formatDetailStatus(request);

  return [
    `Request #${String(position)}: ${request.method ?? 'GET'} ${redactSensitiveUrl(request.url)}`,
    `Status: ${status}`,
    `Resource type: ${request.resourceType ?? '(unknown)'}`,
    `MIME type: ${request.mimeType ?? '(unknown)'}`,
    'Request headers:',
    formatHeaders(request.requestHeaders),
    'Response headers:',
    formatHeaders(request.responseHeaders),
    `Request body: ${request.postData === undefined || request.postData === '' ? '(none)' : "(use part: 'request-body')"}`,
  ].join('\n');
};
