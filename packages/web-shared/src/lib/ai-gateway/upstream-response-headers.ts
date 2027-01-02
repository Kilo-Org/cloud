import { NextResponse } from 'next/server';
import {
  FORWARDED_UPSTREAM_HEADERS,
  RETRY_HEADERS,
  buildUpstreamOutputHeaders,
} from '@kilocode/ai-gateway-secure-proxy-contracts';
import { isKiloAutoModel } from '@kilocode/web-shared/lib/ai-gateway/auto-model';

export { FORWARDED_UPSTREAM_HEADERS, RETRY_HEADERS };

/** The concrete model an auto model request was served by; absent on direct model responses. */
export const RESOLVED_MODEL_HEADER = 'x-kilo-resolved-model';

/** Set when a non-free request fell back from configured customer credentials to Kilo credits. */
export const KILO_CREDITS_FALLBACK_HEADER = 'x-kilo-credits-fallback';

export function setResolvedModelHeader<T extends Response>(
  response: T,
  resolvedModel: string,
  requestedModel: string
): T {
  if (isKiloAutoModel(requestedModel)) response.headers.set(RESOLVED_MODEL_HEADER, resolvedModel);
  return response;
}

export function setKiloCreditsFallbackHeader<T extends Response>(
  response: T,
  fellBackToKiloCredits: boolean
): T {
  if (fellBackToKiloCredits) response.headers.set(KILO_CREDITS_FALLBACK_HEADER, 'true');
  return response;
}

// What inference endpoints answer. Every other upstream type, such as an HTML page a custom
// upstream returns, is sent as plain text so a browser never renders it on Kilo's origin.
const CLIENT_CONTENT_TYPE =
  /^(?:application\/(?:[\w.-]+\+)?json|text\/(?:event-stream|plain|vtt)|application\/x-subrip)\s*(?:;|$)/i;

const PLAIN_TEXT = 'text/plain; charset=utf-8';

export function getOutputHeaders(response: Response) {
  const outputHeaders = buildUpstreamOutputHeaders(response);
  const contentType = outputHeaders.get('content-type');
  if (contentType !== null && !CLIENT_CONTENT_TYPE.test(contentType)) {
    outputHeaders.set('content-type', PLAIN_TEXT);
  }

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
