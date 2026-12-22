import {
  FORWARDED_UPSTREAM_HEADERS,
  SECURE_PROXY_BODY_KEY,
  SecureProxyRequestBodySchema,
  parseTraceContext,
  traceHeaders,
  traceLogFields,
} from '@kilocode/ai-gateway-secure-proxy-contracts';
import type { WaitUntil } from '@kilocode/verify';
import { NextResponse, after } from 'next/server';
import { createServiceTokenAdmission } from './credential-admission';

function getOutputHeaders(response: Response) {
  const outputHeaders = new Headers();

  for (const headerKey of FORWARDED_UPSTREAM_HEADERS) {
    const value = response.headers.get(headerKey);
    if (value) outputHeaders.set(headerKey, value);
  }
  // Vercel modifies encoding/compression, which breaks streamed responses.
  outputHeaders.set('Content-Encoding', 'identity');
  outputHeaders.set('Cache-Control', 'no-cache, no-transform');

  return outputHeaders;
}

function wrapInSafeNextResponse(response: Response) {
  return new NextResponse(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: getOutputHeaders(response),
  });
}

function errorResponse(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

function isRedirect(response: Response) {
  return response.status >= 300 && response.status < 400;
}

function describeFetchError(error: unknown) {
  const cause = error instanceof Error ? error.cause : undefined;
  return {
    errorName: error instanceof Error ? error.name : typeof error,
    causeName: cause instanceof Error ? cause.name : undefined,
    causeCode:
      typeof cause === 'object' && cause !== null && 'code' in cause
        ? String(cause.code)
        : undefined,
  };
}

export type SecureProxyHandlerOptions = {
  /** Keeps the verifier's key-set refresh alive after the response; Next's `after` by default. */
  waitUntil?: WaitUntil;
};

/**
 * The relay verifies the gateway service token before reading the body.
 */
export function createSecureProxyHandler({ waitUntil = after }: SecureProxyHandlerOptions = {}): (
  request: Request
) => Promise<Response> {
  const admitServiceToken = createServiceTokenAdmission(waitUntil);

  return async request => {
    const refused = await admitServiceToken(request);
    return refused ?? forward(request);
  };
}

export const handleSecureProxyRequest = createSecureProxyHandler();

// Upstream URLs, headers, and error messages can carry credentials, so logs name only the host.
async function forward(request: Request): Promise<Response> {
  const traceContext = parseTraceContext(request.headers);
  const traceFields = traceLogFields(traceContext);
  const parsed = SecureProxyRequestBodySchema.safeParse(
    await request.json().catch(() => undefined)
  );
  if (!parsed.success) {
    console.warn('[secure-proxy] Rejected invalid request body', {
      issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), code: issue.code })),
      ...traceFields,
    });
    return errorResponse(400, 'Invalid secure proxy request');
  }
  const { [SECURE_PROXY_BODY_KEY]: config, ...body } = parsed.data;
  const upstreamHost = new URL(config.url).host;

  let headers: Headers;
  try {
    headers = new Headers(config.headers);
  } catch {
    console.warn('[secure-proxy] Rejected invalid upstream headers', {
      upstreamHost,
      headerNames: Object.keys(config.headers),
      ...traceFields,
    });
    return errorResponse(400, 'Invalid secure proxy headers');
  }
  headers.delete('traceparent');
  headers.delete('tracestate');
  for (const [key, value] of Object.entries(traceHeaders(traceContext))) {
    headers.set(key, value);
  }
  headers.set('Content-Type', 'application/json');

  const startedAt = performance.now();
  let response: Response;
  try {
    // No SSRF check here on purpose: this is an internal service whose only
    // caller is the gateway, which applies its upstream URL policy to
    // `config.url` before relaying. The endpoint is publicly reachable, but
    // admission requires an STS forward token from the `ai-gateway` workload.
    response = await fetch(config.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      // Following a redirect would resend the upstream credentials to a host the config did not name.
      redirect: 'manual',
      signal: request.signal,
    });
  } catch (error) {
    const details = { upstreamHost, ...describeFetchError(error), ...traceFields };
    if (request.signal.aborted) {
      console.warn('[secure-proxy] Client disconnected before upstream responded', details);
    } else {
      console.error('[secure-proxy] Upstream request failed', details);
    }
    return errorResponse(502, 'Upstream request failed');
  }
  const headersAfterMs = Math.round(performance.now() - startedAt);

  if (isRedirect(response)) {
    await response.body?.cancel();
    console.error('[secure-proxy] Upstream responded with a redirect', {
      upstreamHost,
      status: response.status,
      ...traceFields,
    });
    return errorResponse(
      502,
      `Upstream responded with a redirect (HTTP ${response.status}), which the secure proxy does not follow`
    );
  }

  const logUpstreamResponse = response.ok ? console.log : console.warn;
  logUpstreamResponse('[secure-proxy] Upstream responded', {
    upstreamHost,
    status: response.status,
    headersAfterMs,
    ...traceFields,
  });

  return wrapInSafeNextResponse(response);
}
