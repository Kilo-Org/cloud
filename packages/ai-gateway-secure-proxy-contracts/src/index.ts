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
  parseTraceContext,
  parseTraceparent,
  traceHeaders,
  traceLogFields,
  validateTracestate,
  type TraceContext,
  type TraceContextHeaders,
} from './trace';

export { isIpAddress, isPublicIp } from './ip-address';
export { normalizeUpstreamHostname } from './upstream-hostname';
export { matchesCanonicalSecureProxyOrigin, parseCanonicalSecureProxyOrigin } from './origin';
