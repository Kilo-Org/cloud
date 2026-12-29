/**
 * W3C Trace Context propagation for manual security-sync ingress, queue, and downstream hops.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the manual routes
 * capture the caller's trace context explicitly, carry it on the queued command, and the
 * consumer forwards it to GitHub through both the direct and organization-scoped egress paths.
 * Parsing and validation rules live in the shared runtime-neutral contracts module.
 */

import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import {
  parseQueueTraceContext,
  traceHeaders,
  type TraceContext,
} from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';

export {
  parseQueueTraceContext,
  parseTraceContext,
  parseTraceparent,
  toQueueTraceCarrier,
  traceHeaders,
  traceLogFields,
  validateTracestate,
} from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';
export type {
  QueueTraceCarrier,
  TraceContext,
  TraceContextHeaders,
} from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';

/**
 * Validate and strip `trace_context` from a queued security-sync command before schema parsing,
 * so Zod's object stripping does not discard the trace carrier and a malformed carrier never
 * causes a queued command to be rejected.
 */
export function extractQueueTraceContext(body: unknown): {
  body: unknown;
  trace: TraceContext | undefined;
} {
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    !Object.hasOwn(body, 'trace_context')
  ) {
    return { body, trace: undefined };
  }
  const { trace_context: rawCarrier, ...rest } = body as Record<string, unknown>;
  return { body: rest, trace: parseQueueTraceContext(rawCarrier) };
}

/**
 * Wrap a fetch implementation so validated trace headers are attached to each outbound request,
 * preserving headers already present on the input Request or init. An absent trace returns the
 * raw implementation unchanged.
 */
export function withTraceFetch(
  trace: TraceContext | undefined,
  fetchImpl: typeof fetch = fetch
): typeof fetch {
  if (!trace) return fetchImpl;
  const traceHeaderValues = traceHeaders(trace);
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const merged = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers !== undefined) {
      new Headers(init.headers).forEach((value, key) => merged.set(key, value));
    }
    if (traceHeaderValues.tracestate === undefined) {
      merged.delete('tracestate');
    }
    for (const [name, value] of Object.entries(traceHeaderValues)) {
      merged.set(name, value);
    }
    return fetchImpl(input, { ...init, headers: merged });
  };
}

/**
 * Wrap a lazy GitHub egress resolver so both a resolved egress fetch and the direct fetch
 * fallback carry the validated trace context, without resolving egress when no request is made.
 */
export function tracedGitHubEgress(
  resolve: () => Promise<GitHubEgressFetch | null>,
  trace: TraceContext | undefined
): () => Promise<GitHubEgressFetch | null> {
  if (!trace) return resolve;
  return async () => {
    const egress = await resolve();
    return withTraceFetch(trace, egress ?? fetch);
  };
}
