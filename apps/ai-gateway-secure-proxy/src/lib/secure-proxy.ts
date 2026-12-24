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
import {
  createPinnedLookup,
  pinnedHttpsRequest,
  validateAndResolveUpstreamUrl,
  type ResolveHostAddresses,
  type UpstreamTransport,
  type UpstreamUrlDecision,
} from './upstream-url-policy';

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
  /** Resolves an upstream hostname to its IP addresses; uses system DNS (c-ares) by default. */
  resolveHostAddresses?: ResolveHostAddresses;
  /** Sends a validated, DNS-pinned HTTPS request; uses `pinnedHttpsRequest` by default. */
  sendUpstreamRequest?: UpstreamTransport;
};

type ForwardDeps = {
  resolveHostAddresses?: ResolveHostAddresses;
  sendUpstreamRequest: UpstreamTransport;
};

/** The gateway caps an inference body at the same size and adds only the small relay config. */
const MAX_REQUEST_BYTES = 65 * 1024 * 1024;

/** The gateway gives its own caller the same time to upload an inference body. */
const BODY_READ_TIMEOUT_MS = 120_000;

/**
 * Reads a JSON body up to the byte cap; undefined for one that is not JSON or cannot be read, also
 * because the caller disconnected or the upload passed its deadline.
 */
async function readRequestJson(request: Request): Promise<{ tooLarge: boolean; json?: unknown }> {
  if (Number(request.headers.get('content-length')) > MAX_REQUEST_BYTES) {
    void request.body?.cancel().catch(() => undefined);
    return { tooLarge: true };
  }
  const reader = request.body?.getReader();
  if (!reader) return { tooLarge: false };
  const decoder = new TextDecoder();
  let text = '';
  let totalBytes = 0;
  const stopped = new AbortController();
  const stop = () => {
    stopped.abort();
    // Cancelling ends a pending read as if the body were complete.
    void reader.cancel().catch(() => undefined);
  };
  const timeout = setTimeout(stop, BODY_READ_TIMEOUT_MS);
  request.signal.addEventListener('abort', stop, { once: true });
  if (request.signal.aborted) stop();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (stopped.signal.aborted) return { tooLarge: false };
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_REQUEST_BYTES) {
        void reader.cancel().catch(() => undefined);
        return { tooLarge: true };
      }
      text += decoder.decode(value, { stream: true });
    }
    return { tooLarge: false, json: JSON.parse(text + decoder.decode()) as unknown };
  } catch {
    return { tooLarge: false };
  } finally {
    clearTimeout(timeout);
    request.signal.removeEventListener('abort', stop);
    reader.releaseLock();
  }
}

/**
 * The relay verifies the gateway service token before reading the body.
 */
export function createSecureProxyHandler({
  waitUntil = after,
  resolveHostAddresses,
  sendUpstreamRequest = pinnedHttpsRequest,
}: SecureProxyHandlerOptions = {}): (request: Request) => Promise<Response> {
  const admitServiceToken = createServiceTokenAdmission(waitUntil);
  const deps: ForwardDeps = { resolveHostAddresses, sendUpstreamRequest };

  return async request => {
    const refused = await admitServiceToken(request);
    return refused ?? forward(request, deps);
  };
}

export const handleSecureProxyRequest = createSecureProxyHandler();

// Upstream URLs, headers, and error messages can carry credentials, so logs name only the host.
async function forward(request: Request, deps: ForwardDeps): Promise<Response> {
  const traceContext = parseTraceContext(request.headers);
  const traceFields = traceLogFields(traceContext);
  const read = await readRequestJson(request);
  if (read.tooLarge) {
    console.warn('[secure-proxy] Rejected oversized request body', traceFields);
    return errorResponse(413, 'Secure proxy request is too large');
  }
  const parsed = SecureProxyRequestBodySchema.safeParse(read.json);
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
  headers.delete('host');
  headers.delete('traceparent');
  headers.delete('tracestate');
  for (const [key, value] of Object.entries(traceHeaders(traceContext))) {
    headers.set(key, value);
  }
  headers.set('Content-Type', 'application/json');

  // Re-validate the upstream URL and resolve DNS once on the relay hop itself,
  // then dial only a verified public IP from that single resolution.
  let decision: UpstreamUrlDecision;
  try {
    decision = await validateAndResolveUpstreamUrl(config.url, {
      resolveHostAddresses: deps.resolveHostAddresses,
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

  if (!decision.allowed) {
    const transient = decision.violation === 'dns_lookup_failed';
    const logRejection = transient ? console.warn : console.error;
    logRejection('[secure-proxy] Upstream URL rejected', {
      upstreamHost,
      violation: decision.violation,
      ...traceFields,
    });
    return transient
      ? errorResponse(503, 'Upstream host could not be resolved')
      : errorResponse(502, 'Upstream URL is not allowed');
  }

  const lookup = createPinnedLookup(decision.hostname, decision.addresses);
  const startedAt = performance.now();
  let response: Response;
  try {
    response = await deps.sendUpstreamRequest({
      url: decision.url,
      hostname: decision.hostname,
      addresses: decision.addresses,
      lookup,
      method: 'POST',
      headers,
      body: JSON.stringify(body),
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
