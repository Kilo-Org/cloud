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

/**
 * `value` when it is exactly its own `https:` origin, so nothing but scheme, host and port:
 * no credentials, path, query, fragment, default port or case variation. Null otherwise.
 */
export function canonicalHttpsOrigin(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === 'https:' && url.origin === value ? value : null;
}

/**
 * Whether `proxyUrl` is on `expectedOrigin`, which must be exactly an `https:` origin. An unset
 * or invalid expected origin matches nothing.
 */
export function isSecureProxyOrigin(proxyUrl: string, expectedOrigin: string | undefined): boolean {
  if (!expectedOrigin) return false;
  const origin = canonicalHttpsOrigin(expectedOrigin);
  if (origin === null || !URL.canParse(proxyUrl)) return false;
  return new URL(proxyUrl).origin === origin;
}

/** `url` is the full upstream URL and `headers` are all upstream request headers. */
export const SecureProxyForwardSchema = z.object({
  url: SecureProxyUpstreamUrlSchema,
  headers: z.record(z.string(), z.string()),
});

export type SecureProxyForward = z.infer<typeof SecureProxyForwardSchema>;

export const SecureProxyRequestBodySchema = z.looseObject({
  [SECURE_PROXY_BODY_KEY]: SecureProxyForwardSchema,
});
