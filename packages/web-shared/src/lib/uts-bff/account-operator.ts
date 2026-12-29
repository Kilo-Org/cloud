import 'server-only';
import {
  createUtsAccountOperator,
  UTS_ENDPOINTS,
  type WebAuthorityHeartbeatRequest,
} from '@kilocode/uts-contracts';
import { stsServiceToken, stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { STS_URL } from '@kilocode/web-shared/lib/config.server';
import { stsIssuerOfDeployment } from '@kilocode/web-shared/lib/sts-deployment';
import { utsBrowserSessionServingEnvironment } from './browser-session-config';
import { createUtsAuthorityHeartbeat, createUtsImportReadiness } from './account-import-readiness';
import { webAuthorityTransportConfig } from './web-authority-transport';
import {
  currentTraceContext,
  parseTraceContext,
  traceHeaders,
} from '../observability/trace-context';

function isTraceHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'traceparent' || lower === 'tracestate';
}

function hasExplicitTraceHeaders(headers: HeadersInit | undefined): boolean {
  if (headers === undefined) return false;
  if (headers instanceof Headers) return headers.has('traceparent') || headers.has('tracestate');
  if (Array.isArray(headers)) return headers.some(([name]) => isTraceHeaderName(name));
  return Object.keys(headers).some(isTraceHeaderName);
}

/**
 * Adds the active request's validated W3C trace context to outbound operator
 * calls. Explicit trace headers on `init.headers` (or an input `Request` when
 * `init.headers` is absent) are validated and sanitized instead, matching the
 * Worker's `postWeb`; untraced calls pass through as-is.
 */
export const fetchWithTraceContext: typeof fetch = (input, init) => {
  const inputHeaders = input instanceof Request ? input.headers : undefined;
  const effectiveHeaders = init?.headers ?? inputHeaders;
  const explicit = hasExplicitTraceHeaders(effectiveHeaders);
  const ambient = currentTraceContext();
  if (!explicit && ambient === undefined) return globalThis.fetch(input, init);
  const headers = new Headers(effectiveHeaders);
  if (explicit) {
    const parsed = parseTraceContext(headers);
    headers.delete('traceparent');
    headers.delete('tracestate');
    for (const [name, value] of Object.entries(traceHeaders(parsed))) headers.set(name, value);
  } else {
    for (const [name, value] of Object.entries(traceHeaders(ambient))) headers.set(name, value);
  }
  return globalThis.fetch(input, { ...init, headers });
};

export const utsAccountOperator = createUtsAccountOperator({
  mint: request => stsServiceToken('production', request),
  fetchImpl: fetchWithTraceContext,
});

export function webMirrorAccountOperator() {
  const environment = utsBrowserSessionServingEnvironment();
  if (environment === 'production') return utsAccountOperator;
  const stsIssuer = stsIssuerOfDeployment(process.env, STS_URL);
  if (environment === null || stsIssuer === null) return null;
  return createUtsAccountOperator({
    issuer: UTS_ENDPOINTS[environment].issuer,
    mint: request => stsServiceTokenFrom(stsIssuer, request),
    fetchImpl: fetchWithTraceContext,
  });
}

export const utsImportAuthorityReady = createUtsImportReadiness(
  UTS_ENDPOINTS.production.issuer,
  request => stsServiceToken('production', request)
);

export async function sendUtsAuthorityHeartbeat(
  signal: AbortSignal,
  request: WebAuthorityHeartbeatRequest
) {
  const config = webAuthorityTransportConfig();
  if (!config) return 'refused' as const;
  return createUtsAuthorityHeartbeat(config.issuer, ({ scope }) => config.mint(scope))(
    signal,
    request
  );
}
