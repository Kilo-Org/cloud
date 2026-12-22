import {
  SECURE_PROXY_BODY_KEY,
  traceHeaders,
  type SecureProxyForward,
  type TraceContext,
} from '@kilocode/ai-gateway-secure-proxy-contracts';

export function buildSecureProxyRequest({
  proxyUrl,
  authorization,
  upstreamUrl,
  upstreamHeaders,
  body,
  traceContext,
}: {
  proxyUrl: string;
  /** The complete `Authorization` value, from `secureProxyCredential`. */
  authorization: string;
  upstreamUrl: string;
  upstreamHeaders: Headers;
  body: object;
  traceContext?: TraceContext;
}) {
  return {
    url: proxyUrl,
    headers: new Headers({
      'Content-Type': 'application/json',
      Authorization: authorization,
      ...traceHeaders(traceContext),
    }),
    body: JSON.stringify({
      ...body,
      [SECURE_PROXY_BODY_KEY]: {
        url: upstreamUrl,
        headers: Object.fromEntries(upstreamHeaders),
      } satisfies SecureProxyForward,
    }),
  };
}
