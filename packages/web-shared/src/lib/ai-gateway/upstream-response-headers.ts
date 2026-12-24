import { NextResponse } from 'next/server';
import {
  FORWARDED_UPSTREAM_HEADERS,
  RETRY_HEADERS,
} from '@kilocode/ai-gateway-secure-proxy-contracts';
import { isKiloAutoModel } from '@kilocode/web-shared/lib/ai-gateway/auto-model';

export { FORWARDED_UPSTREAM_HEADERS, RETRY_HEADERS };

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

// What inference endpoints answer. Every other upstream type, such as an HTML page a custom
// upstream returns, is sent as plain text so a browser never renders it on Kilo's origin.
const CLIENT_CONTENT_TYPE =
  /^(?:application\/(?:[\w.-]+\+)?json|text\/(?:event-stream|plain|vtt)|application\/x-subrip)\s*(?:;|$)/i;

const PLAIN_TEXT = 'text/plain; charset=utf-8';

export function getOutputHeaders(response: Response) {
  const outputHeaders = new Headers();

  for (const headerKey of FORWARDED_UPSTREAM_HEADERS) {
    const value = response.headers.get(headerKey);
    if (value) outputHeaders.set(headerKey, value);
  }
  const contentType = outputHeaders.get('content-type');
  if (contentType !== null && !CLIENT_CONTENT_TYPE.test(contentType)) {
    outputHeaders.set('content-type', PLAIN_TEXT);
  }
  outputHeaders.set('Content-Encoding', 'identity');
  // Content-Encoding: identity is here because Vercel modifies encoding/compression and causes issues
  // no-transform keeps a proxy in front of the gateway, such as the web app's rewrite to the
  // ai-gateway app in local dev, from compressing a stream and holding it until the end.
  outputHeaders.set('Cache-Control', 'no-cache, no-transform');

  return outputHeaders;
}

export function wrapInSafeNextResponse(response: Response) {
  const headers = getOutputHeaders(response);
  // A browser would guess the type of an unlabelled body, and could render it as HTML.
  if (response.body && !headers.has('content-type')) headers.set('content-type', PLAIN_TEXT);
  return new NextResponse(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
