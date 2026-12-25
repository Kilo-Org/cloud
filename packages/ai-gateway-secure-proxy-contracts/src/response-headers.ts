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
 * Copies allowlisted upstream response headers and sets streaming-protection headers without
 * mutating the upstream response.
 */
export function getForwardedUpstreamHeaders(response: Response): Headers {
  const outputHeaders = new Headers();

  for (const headerKey of FORWARDED_UPSTREAM_HEADERS) {
    const value = response.headers.get(headerKey);
    if (value) outputHeaders.set(headerKey, value);
  }
  // Vercel modifies encoding/compression, which breaks streamed responses.
  outputHeaders.set('Content-Encoding', 'identity');
  // no-transform keeps a proxy in front of the gateway, such as the web app's rewrite to the
  // ai-gateway app in local dev, from compressing a stream and holding it until the end.
  outputHeaders.set('Cache-Control', 'no-cache, no-transform');

  return outputHeaders;
}
