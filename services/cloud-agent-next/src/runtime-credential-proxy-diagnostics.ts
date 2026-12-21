import { logger } from './logger.js';
import type { RuntimeCredentialProxyRoute } from './kilo/runtime-credential-proxy-routes.js';

/** Stable searchable tag for one failed runtime credential proxy request. */
export const RUNTIME_PROXY_REQUEST_FAILED_LOG_TAG = 'runtime_proxy_request_failed';

/**
 * Closed set of local authorization checks that can reject a runtime credential
 * proxy request before it reaches the upstream gateway. Retained evidence names
 * one bounded stage so a local rejection is distinguishable from an upstream
 * status.
 *
 * `resolve` means the session credential could not be resolved. `route` means
 * the facade has no allowlist entry for the method, path or body, so the
 * request was refused without a credential or upstream call.
 */
export const RUNTIME_PROXY_REJECTION_STAGES = [
  'handle',
  'context',
  'fence',
  'authorization',
  'grant',
  'token',
  'resolve',
  'route',
] as const;
export type RuntimeProxyRejectionStage = (typeof RUNTIME_PROXY_REJECTION_STAGES)[number];

/**
 * Fixed-shape description of the request that failed. `pathShape` keeps only
 * route words; every other segment becomes a placeholder, so the shape never
 * carries an id, a query string or a credential.
 */
export type RuntimeProxyRequestShape = {
  proxyRoute: RuntimeCredentialProxyRoute;
  requestMethod: string;
  pathShape: string;
};

const REQUEST_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
]);
const ROUTE_WORD = /^(?:[a-z][a-z_-]{0,31}|v\d{1,2})$/;
const MAX_PATH_SEGMENTS = 8;
const MAX_PATH_SHAPE_LENGTH = 160;

function pathSegmentShape(segment: string, knownIds: ReadonlyMap<string, string>): string {
  const known = knownIds.get(segment);
  if (known) return known;
  return segment === '' || ROUTE_WORD.test(segment) ? segment : ':id';
}

/**
 * Builds the bounded request shape for a proxy diagnostic. The caller passes
 * the facade-relative path without its query string. The session's own
 * organization and Kilo session ids get named placeholders, so the shape tells
 * an own-scope request from one that names another id.
 */
export function runtimeProxyRequestShape(input: {
  route: RuntimeCredentialProxyRoute;
  method: string;
  path: string;
  organizationId?: string;
  kiloSessionId?: string;
}): RuntimeProxyRequestShape {
  const knownIds = new Map<string, string>();
  if (input.organizationId) knownIds.set(input.organizationId, ':organizationId');
  if (input.kiloSessionId) knownIds.set(input.kiloSessionId, ':kiloSessionId');
  const segments = input.path.split('/').slice(1);
  const shaped = segments
    .slice(0, MAX_PATH_SEGMENTS)
    .map(segment => pathSegmentShape(segment, knownIds));
  if (segments.length > MAX_PATH_SEGMENTS) shaped.push('...');
  return {
    proxyRoute: input.route,
    requestMethod: REQUEST_METHODS.has(input.method) ? input.method : 'OTHER',
    pathShape: `/${shaped.join('/')}`.slice(0, MAX_PATH_SHAPE_LENGTH),
  };
}

/**
 * Opaque correlation IDs already in scope at the proxy decision point. Never a
 * token, credential, URL, hostname, path, user identifier or response body.
 */
export type RuntimeProxyCorrelation = {
  sessionId?: string | null;
  kiloSessionId?: string | null;
  allocationId?: string | null;
  wrapperInstanceId?: string | null;
  connectionId?: string | null;
};

/**
 * Bounded fingerprint of a failed upstream response. It tells which layer
 * produced the status (Vercel firewall, Vercel platform, Cloudflare, or the
 * application) without retaining credentials or response payloads.
 */
export type UpstreamFailureEvidence = {
  upstreamServer?: string;
  upstreamContentType?: string;
  upstreamVercelId?: string;
  upstreamVercelMitigated?: string;
  upstreamVercelError?: string;
  upstreamCfRay?: string;
  upstreamErrorCode?: string;
  upstreamErrorExcerpt?: string;
};

type RuntimeProxyRequestFailure =
  | { upstreamAttempted: false; rejectionStage: RuntimeProxyRejectionStage }
  | { upstreamAttempted: true; upstreamStatus: number; evidence?: UpstreamFailureEvidence };

const EVIDENCE_HEADERS = [
  ['upstreamServer', 'server'],
  ['upstreamContentType', 'content-type'],
  ['upstreamVercelId', 'x-vercel-id'],
  ['upstreamVercelMitigated', 'x-vercel-mitigated'],
  ['upstreamVercelError', 'x-vercel-error'],
  ['upstreamCfRay', 'cf-ray'],
] as const satisfies ReadonlyArray<readonly [keyof UpstreamFailureEvidence, string]>;

const MAX_HEADER_LENGTH = 128;
const MAX_EXCERPT_LENGTH = 160;
const MAX_ERROR_CODE_LENGTH = 64;
const MAX_BODY_BYTES = 2048;
const BODY_READ_TIMEOUT_MS = 500;

// Authentication, authorization and rate-limit refusals carry a provider error
// payload. Every other failure status keeps only the response headers.
const RATE_LIMIT_STATUS = 429;
const EVIDENCE_BODY_STATUSES: ReadonlySet<number> = new Set([401, 403, RATE_LIMIT_STATUS]);

// A provider error code is one machine token: no spaces, quotes, punctuation or
// long free text. Anything else is dropped instead of logged.
const ERROR_CODE_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function boundedText(value: string, maximumLength: number): string | undefined {
  const collapsed = value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return collapsed ? collapsed.slice(0, maximumLength) : undefined;
}

function redactCredentials(value: string): string {
  return value
    .replace(/bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, '[redacted]')
    .replace(/\b(sk|pk|rk)-[\w-]+/gi, '[redacted]')
    .replace(
      /\b([a-z_-]*(?:key|token|secret|password|authorization))(["']?\s*[:=]\s*["']?)[^\s"',;&)]+/gi,
      '$1$2[redacted]'
    )
    .replace(/[A-Za-z0-9_-]{24,}/g, '[redacted]');
}

async function readBodyPrefix(response: Response): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>(resolve => {
    timer = setTimeout(() => resolve(null), BODY_READ_TIMEOUT_MS);
  });
  const read = async (): Promise<string> => {
    while (size < MAX_BODY_BYTES) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const bytes = new Uint8Array(chunk.value);
      size += bytes.byteLength;
      text += decoder.decode(bytes, { stream: true });
    }
    return text + decoder.decode();
  };
  try {
    return await Promise.race([read(), timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  }
}

function jsonErrorMessage(record: Record<string, unknown>): string | undefined {
  const nested =
    typeof record.error === 'object' && record.error !== null
      ? (record.error as Record<string, unknown>).message
      : undefined;
  return [record.error, nested, record.message].find(
    (value): value is string => typeof value === 'string'
  );
}

function textErrorExcerpt(body: string, contentType: string | null): string | undefined {
  if (contentType?.includes('html')) {
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(body)?.[1];
    const text =
      title?.trim() ||
      body.replace(/<(script|style)[^>]*>[\s\S]*?(<\/\1>|$)/gi, ' ').replace(/<[^>]*>?/g, ' ');
    return boundedText(redactCredentials(text), MAX_EXCERPT_LENGTH);
  }
  return boundedText(redactCredentials(body), MAX_EXCERPT_LENGTH);
}

/**
 * Names the provider error code when the JSON body carries one. Providers put
 * it in `error.code`, `error.type` or, for a flat envelope, top-level `code`.
 */
function providerErrorCode(record: Record<string, unknown>): string | undefined {
  const nested =
    typeof record.error === 'object' && record.error !== null
      ? (record.error as Record<string, unknown>)
      : undefined;
  const candidate = [nested?.code, nested?.type, record.code].find(
    (value): value is string | number =>
      (typeof value === 'string' && value.trim() !== '') ||
      (typeof value === 'number' && Number.isFinite(value))
  );
  if (candidate === undefined) return undefined;
  const code = redactCredentials(String(candidate)).trim().slice(0, MAX_ERROR_CODE_LENGTH);
  return ERROR_CODE_SHAPE.test(code) ? code : undefined;
}

function jsonRecord(body: string, contentType: string | null): Record<string, unknown> | undefined {
  if (!contentType?.includes('json')) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fixed labels for recognized rate-limit messages. The provider text itself
 * never reaches the log: a matching row is the only source of a 429 excerpt.
 */
const RATE_LIMIT_LABELS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\btokens? per minute\b|\btpm\b/i, 'tokens per minute limit'],
  [/\brequests? per minute\b|\brpm\b/i, 'requests per minute limit'],
  [/\bquota\b|insufficient_quota/i, 'quota exceeded'],
  [/\boverload(?:ed)?\b/i, 'provider overloaded'],
  [/\bconcurren\w*/i, 'concurrency limit'],
];

/**
 * Reads only the structured provider error message, which is matched against
 * the fixed label table. A flat `message`, a bare string `error`, raw text and
 * HTML are not used.
 */
function rateLimitErrorMessage(record: Record<string, unknown>): string | undefined {
  if (typeof record.error !== 'object' || record.error === null) return undefined;
  const message = (record.error as Record<string, unknown>).message;
  return typeof message === 'string' ? message : undefined;
}

/**
 * Maps the structured provider message or the provider code to one fixed
 * label. Unrecognized text produces no label, so it never reaches the log.
 */
function rateLimitLabel(
  record: Record<string, unknown>,
  code: string | undefined
): string | undefined {
  const subject = [rateLimitErrorMessage(record), code].filter(Boolean).join(' ');
  return RATE_LIMIT_LABELS.find(([pattern]) => pattern.test(subject))?.[1];
}

type ErrorBodyEvidence = Pick<
  UpstreamFailureEvidence,
  'upstreamErrorCode' | 'upstreamErrorExcerpt'
>;

function errorBodyEvidence(body: string, contentType: string | null): ErrorBodyEvidence {
  const record = jsonRecord(body, contentType);
  const message = record ? jsonErrorMessage(record) : undefined;
  if (message) {
    return {
      upstreamErrorExcerpt: boundedText(redactCredentials(message), MAX_EXCERPT_LENGTH),
    };
  }
  return {
    upstreamErrorExcerpt: textErrorExcerpt(body, contentType),
  };
}

function rateLimitBodyEvidence(body: string, contentType: string | null): ErrorBodyEvidence {
  const record = jsonRecord(body, contentType);
  if (!record) return {};
  const code = providerErrorCode(record);
  const label = rateLimitLabel(record, code);
  const evidence: ErrorBodyEvidence = {};
  if (code) evidence.upstreamErrorCode = code;
  if (label) evidence.upstreamErrorExcerpt = label;
  return evidence;
}

/**
 * Reads bounded evidence from a failed upstream response. Authentication and
 * authorization statuses contribute a redacted text or JSON excerpt. A
 * rate-limit status contributes the provider error code and, when the
 * structured provider message matches a known pattern, one fixed label. The
 * provider message text itself is never logged. The body is read from a clone,
 * so the caller can still return the original response unchanged.
 */
export async function readUpstreamFailureEvidence(
  response: Response
): Promise<UpstreamFailureEvidence> {
  const evidence: UpstreamFailureEvidence = {};
  for (const [field, header] of EVIDENCE_HEADERS) {
    const value = response.headers.get(header);
    const bounded = value ? boundedText(value, MAX_HEADER_LENGTH) : undefined;
    if (bounded) evidence[field] = bounded;
  }
  if (EVIDENCE_BODY_STATUSES.has(response.status)) {
    let body: string | null;
    try {
      body = await readBodyPrefix(response.clone());
    } catch {
      body = null;
    }
    if (body) {
      const contentType = response.headers.get('content-type');
      const bodyEvidence =
        response.status === RATE_LIMIT_STATUS
          ? rateLimitBodyEvidence(body, contentType)
          : errorBodyEvidence(body, contentType);
      if (bodyEvidence.upstreamErrorCode) {
        evidence.upstreamErrorCode = bodyEvidence.upstreamErrorCode;
      }
      if (bodyEvidence.upstreamErrorExcerpt) {
        evidence.upstreamErrorExcerpt = bodyEvidence.upstreamErrorExcerpt;
      }
    }
  }
  return evidence;
}

/**
 * Emits exactly one bounded diagnostic for a failed runtime credential proxy
 * request: a named local rejection stage, or the upstream HTTP status when the
 * request reached the gateway. Successful requests must not call this.
 */
export function logRuntimeProxyRequestFailed(
  input: RuntimeProxyCorrelation &
    RuntimeProxyRequestFailure & { request?: RuntimeProxyRequestShape }
): void {
  logger
    .withFields({
      logTag: RUNTIME_PROXY_REQUEST_FAILED_LOG_TAG,
      upstreamAttempted: input.upstreamAttempted,
      ...(input.upstreamAttempted
        ? { upstreamStatus: input.upstreamStatus, ...input.evidence }
        : { rejectionStage: input.rejectionStage }),
      ...input.request,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.kiloSessionId ? { kiloSessionId: input.kiloSessionId } : {}),
      ...(input.allocationId ? { allocationId: input.allocationId } : {}),
      ...(input.wrapperInstanceId ? { wrapperInstanceId: input.wrapperInstanceId } : {}),
      ...(input.connectionId ? { connectionId: input.connectionId } : {}),
    })
    .warn('Runtime credential proxy request failed');
}
