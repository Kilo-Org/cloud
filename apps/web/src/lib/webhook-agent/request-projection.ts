import type { EnrichedCapturedRequest } from './webhook-agent-client';

/** One captured request header, reduced to its name and a mask of its value. */
export type ProjectedRequestHeader = {
  name: string;
  valueMask: string;
};

/**
 * Table-level view of a captured webhook request. Raw headers, body and request
 * metadata stay on the server and are fetched only when a viewer expands details.
 */
export type WebhookRequestSummary = Omit<
  EnrichedCapturedRequest,
  'headers' | 'body' | 'queryString' | 'contentType' | 'sourceIp'
>;

/**
 * Admin-scope view of a captured webhook request.
 *
 * Raw header values, the body and request metadata the admin view does not show
 * stay on the server and never reach the admin client.
 */
export type AdminWebhookRequestSummary = WebhookRequestSummary & {
  headers: ProjectedRequestHeader[];
  bodyByteLength: number;
};

/** Minimal captured-request metadata accepted by both full rows and projected worker responses. */
export type RequestSummarySource = Pick<
  EnrichedCapturedRequest,
  | 'id'
  | 'timestamp'
  | 'method'
  | 'path'
  | 'startedAt'
  | 'completedAt'
  | 'processStatus'
  | 'cloudAgentSessionId'
  | 'kiloSessionId'
  | 'errorMessage'
  | 'triggerSource'
>;

/** Admin source: projected responses carry `bodyByteLength`; older workers send the full `body`. */
export type AdminRequestSummarySource = RequestSummarySource & {
  headers: Record<string, string>;
  body?: string;
  bodyByteLength?: number;
};

const MAX_MASK_LENGTH = 8;

/**
 * Mask a header value so the admin view shows that the header was captured
 * without disclosing its value.
 */
export function maskHeaderValue(value: string): string {
  if (!value) return '';
  if (value.length <= 4) return '****';
  return '*'.repeat(Math.min(value.length, MAX_MASK_LENGTH));
}

/**
 * Project a captured request into its table summary. The returned object lists
 * every permitted field explicitly, so a new captured-request field stays on the
 * server until it is added here.
 */
export function summarizeRequest(request: RequestSummarySource): WebhookRequestSummary {
  return {
    id: request.id,
    timestamp: request.timestamp,
    method: request.method,
    path: request.path,
    startedAt: request.startedAt,
    completedAt: request.completedAt,
    processStatus: request.processStatus,
    cloudAgentSessionId: request.cloudAgentSessionId,
    kiloSessionId: request.kiloSessionId,
    errorMessage: request.errorMessage,
    triggerSource: request.triggerSource,
  };
}

/**
 * Project a captured request into the admin-scope response. Header values are
 * masked and the body is reduced to its byte length.
 */
export function summarizeRequestForAdmin(
  request: AdminRequestSummarySource
): AdminWebhookRequestSummary {
  return {
    ...summarizeRequest(request),
    headers: Object.entries(request.headers).map(([name, value]) => ({
      name,
      valueMask: maskHeaderValue(value),
    })),
    bodyByteLength:
      request.bodyByteLength ?? new TextEncoder().encode(request.body ?? '').byteLength,
  };
}
