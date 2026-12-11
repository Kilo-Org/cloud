import { NextResponse } from 'next/server';
import { isKiloAutoModel } from '@kilocode/web-shared/lib/ai-gateway/auto-model';

export const RETRY_HEADERS = ['retry-after', 'retry-after-ms'];

/** The concrete model an auto model request was served by; absent on direct model responses. */
export const RESOLVED_MODEL_HEADER = 'x-kilo-resolved-model';

export function setResolvedModelHeader<T extends Response>(
  response: T,
  resolvedModel: string,
  requestedModel: string
): T {
  if (isKiloAutoModel(requestedModel)) response.headers.set(RESOLVED_MODEL_HEADER, resolvedModel);
  return response;
}

/**
 * Upstream response headers passed through to the caller; all others are dropped.
 * `apps/ai-gateway-secure-proxy/src/lib/secure-proxy.ts` keeps a copy of this list.
 */
const FORWARDED_UPSTREAM_HEADERS = ['date', 'content-type', 'request-id', ...RETRY_HEADERS];

export function getOutputHeaders(response: Response) {
  const outputHeaders = new Headers();

  for (const headerKey of FORWARDED_UPSTREAM_HEADERS) {
    const value = response.headers.get(headerKey);
    if (value) outputHeaders.set(headerKey, value);
  }
  outputHeaders.set('Content-Encoding', 'identity');
  // Content-Encoding: identity is here because Vercel modifies encoding/compression and causes issues
  // no-transform keeps a proxy in front of the gateway, such as the web app's rewrite to the
  // ai-gateway app in local dev, from compressing a stream and holding it until the end.
  outputHeaders.set('Cache-Control', 'no-cache, no-transform');

  return outputHeaders;
}

export function wrapInSafeNextResponse(response: Response) {
  return new NextResponse(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: getOutputHeaders(response),
  });
}
