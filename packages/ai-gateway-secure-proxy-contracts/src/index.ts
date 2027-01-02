import * as z from 'zod';

/** Request body key the AI gateway adds and apps/ai-gateway-secure-proxy reads and removes. */
export const SECURE_PROXY_BODY_KEY = 'kilo_secure_proxy';

/** Retry hints forwarded from upstream responses to the caller. */
export const RETRY_HEADERS = ['retry-after', 'retry-after-ms'] as const;

/** Upstream response headers passed through to the caller; all others are dropped. */
export const FORWARDED_UPSTREAM_HEADERS = [
  'date',
  'content-type',
  'request-id',
  ...RETRY_HEADERS,
] as const;

/**
 * Headers required by RFC 9110 on specific upstream status codes and forwarded only for the
 * matching status: WWW-Authenticate (401, §15.5.2), Allow (405, §15.5.6), and
 * Proxy-Authenticate (407, §15.5.8).
 */
export const STATUS_REQUIRED_UPSTREAM_HEADERS: Readonly<
  Partial<Record<number, readonly string[]>>
> = {
  401: ['www-authenticate'],
  405: ['allow'],
  407: ['proxy-authenticate'],
};

/**
 * Headers that prevent intermediaries from compressing or caching streamed upstream responses.
 * `Content-Encoding: identity` is needed because Vercel modifies encoding/compression, and
 * `no-transform` keeps a proxy in front of the gateway from buffering a stream.
 */
export const UPSTREAM_STREAMING_PROTECTION_HEADERS = {
  'Content-Encoding': 'identity',
  'Cache-Control': 'no-cache, no-transform',
} as const;

/**
 * Builds the response headers forwarded from an upstream response: allowlisted headers only,
 * plus the streaming-protection headers. Never mutates the source response headers.
 */
export function buildUpstreamOutputHeaders(response: Response): Headers {
  const outputHeaders = new Headers();

  for (const headerKey of FORWARDED_UPSTREAM_HEADERS) {
    const value = response.headers.get(headerKey);
    if (value) outputHeaders.set(headerKey, value);
  }
  for (const headerKey of STATUS_REQUIRED_UPSTREAM_HEADERS[response.status] ?? []) {
    const value = response.headers.get(headerKey);
    if (value) outputHeaders.set(headerKey, value);
  }
  for (const [headerKey, value] of Object.entries(UPSTREAM_STREAMING_PROTECTION_HEADERS)) {
    outputHeaders.set(headerKey, value);
  }

  return outputHeaders;
}

/** The most bytes a body can have, and the longest its whole upload can take. */
export type RequestBodyLimit = { maxBytes: number; deadlineMs: number };

/** Inference bodies carry inline images, documents and audio, also over a slow connection. */
export const INFERENCE_BODY_LIMIT: RequestBodyLimit = {
  maxBytes: 64 * 1024 * 1024,
  deadlineMs: 120_000,
};

/** The gateway caps an inference body at the same size and adds only the small relay config. */
export const SECURE_PROXY_MAX_REQUEST_BYTES = INFERENCE_BODY_LIMIT.maxBytes + 1024 * 1024;

export const SecureProxyUpstreamUrlSchema = z.url({ protocol: /^https$/ });

/** `url` is the full upstream URL and `headers` are all upstream request headers. */
export const SecureProxyForwardSchema = z.object({
  url: SecureProxyUpstreamUrlSchema,
  headers: z.record(z.string(), z.string()),
});

export type SecureProxyForward = z.infer<typeof SecureProxyForwardSchema>;

export const SecureProxyRequestBodySchema = z.looseObject({
  [SECURE_PROXY_BODY_KEY]: SecureProxyForwardSchema,
});

export {
  extractQueueTraceContext,
  parseQueueTraceContext,
  parseTraceContext,
  parseTraceparent,
  toQueueTraceCarrier,
  traceHeaders,
  traceLogFields,
  validateTracestate,
  type ExtractQueueTraceContextOptions,
  type QueueTraceCarrier,
  type TraceContext,
  type TraceContextHeaders,
} from './trace';

export { isIpAddress, isPublicIp } from './ip-address';
export { normalizeUpstreamHostname } from './upstream-hostname';
export {
  UpstreamAddressUnverifiedError,
  familyOfIp,
  pickSystemResolverError,
  requestedAddressFamily,
  resolveUpstreamHostWithRetry,
  selectPinnedUpstreamAddresses,
  untilAborted,
  validatePinnedUpstreamAddresses,
  UPSTREAM_DNS_LOOKUP_ATTEMPTS,
  UPSTREAM_DNS_LOOKUP_DEADLINE_MS,
  UPSTREAM_DNS_NO_RECORDS_CODES,
  UPSTREAM_DNS_QUERY_TIMEOUT_MS,
  UPSTREAM_DNS_QUERY_TRIES,
  UPSTREAM_DNS_RETRY_DELAY_MS,
  validateUpstreamUrlHost,
  type ResolveHostAddresses,
  type UpstreamUrlHostDecision,
  type UpstreamUrlViolation,
} from './upstream-url-policy';
export { matchesCanonicalSecureProxyOrigin, parseCanonicalSecureProxyOrigin } from './origin';
