/**
 * The MCP client's SSE probe, marked at its fetch boundary so the network
 * reporter can tell it from any other request.
 *
 * The Streamable HTTP client opens an optional SSE stream with a GET that
 * accepts only `text/event-stream`, and a 405 is the documented "this server
 * offers no stream", on which the SDK returns and carries on over POST. That
 * answer is a protocol fact, not a defect, so it leaves a breadcrumb and no
 * event — but only for the request the client actually made. This module is
 * the mark: the fetch an MCP client is handed is wrapped with
 * {@link withMcpSseProbeMarking}, which recognizes the probe from what the
 * SDK already sends and passes it on under an init object created for that
 * one invocation; the reporter (`install-error-reporting.ts`) exempts only
 * the invocation carrying a marked init. Identity, never the URL: a plain
 * GET to the same endpoint while a probe is still in flight is a different
 * invocation with an unmarked init, so it still reports.
 *
 * A user-configured third-party MCP server is marked the same way, by
 * {@link withRemoteMcpFetchMarking}: any 4xx answer from that server is its
 * protocol answer about a connection the person configured (a stale URL, a
 * server that accepts no POST, a validation refusal), rendered by the row
 * that asked — so it leaves a breadcrumb and no event. A 5xx still reports:
 * it names our discovery path, not their server's answer page. Kilo's OWN
 * MCP server keeps only the SSE-probe mark above, so its other 4xx answers
 * still report. Deliberately dependency-light — the chat modules and their
 * node tests import it, so it must never pull in the Sentry adapter.
 */

import { type NetworkErrorContext } from '@/lib/telemetry/network-errors';

/**
 * The init objects of marked probe invocations. Weak, so a mark lives
 * exactly as long as the invocation that carries it — an abort or a throw
 * needs no cleanup, and simultaneous probes never share a mark.
 */
const mcpSseProbeInits = new WeakSet<RequestInit>();

/**
 * The init objects of marked third-party remote-MCP invocations. Weak for
 * the same reason as {@link mcpSseProbeInits}: a mark lives exactly as long
 * as the invocation carrying it.
 */
const remoteMcpInits = new WeakSet<RequestInit>();

const EVENT_STREAM_ACCEPT = 'text/event-stream';

/** The `Accept` value of a request, or undefined when it names none. Total. */
function acceptOf(input: RequestInfo | URL, init?: RequestInit): string | undefined {
  try {
    const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    if (headers === undefined) {
      return undefined;
    }
    if (headers instanceof Headers) {
      return headers.get('accept') ?? undefined;
    }
    if (Array.isArray(headers)) {
      return headers.find(([name]) => name.toLowerCase() === 'accept')?.[1];
    }
    const name = Object.keys(headers).find(key => key.toLowerCase() === 'accept');
    return name === undefined ? undefined : headers[name];
  } catch {
    return undefined;
  }
}

/**
 * The fetch an MCP client is handed, marking its SSE probes for the
 * reporter. A probe is passed on under a fresh init object (a shallow copy:
 * same method, headers, body, and signal — nothing on the wire changes)
 * whose identity is the mark, so no other caller inherits the exemption.
 */
export function withMcpSseProbeMarking(baseFetch: typeof fetch): typeof fetch {
  return (input, init) => {
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const probe =
      method === 'GET' && acceptOf(input, init)?.trim().toLowerCase() === EVENT_STREAM_ACCEPT;
    if (!probe) {
      return baseFetch(input, init);
    }
    const markedInit: RequestInit = { ...init };
    mcpSseProbeInits.add(markedInit);
    return baseFetch(input, markedInit);
  };
}

/**
 * True when a request targets the configured server itself: same normalized
 * origin and pathname. Anything else through this fetch — an OAuth
 * authorization server's token, refresh, or registration endpoint, say —
 * is not the MCP protocol endpoint and keeps its report. Unparseable URLs
 * fail closed.
 */
function targetsServer(input: RequestInfo | URL, serverUrl: string): boolean {
  try {
    let requestUrl: string | URL = input instanceof Request ? input.url : input;
    if (requestUrl instanceof URL) {
      requestUrl = requestUrl.href;
    }
    const target = new URL(requestUrl);
    const server = new URL(serverUrl);
    return target.origin === server.origin && target.pathname === server.pathname;
  } catch {
    return false;
  }
}

/**
 * The fetch a user-configured third-party MCP client is handed, marking its
 * invocations to the configured server for the reporter. Each call passes
 * on under a fresh shallow-copied init (same method, headers, body, and
 * signal) whose identity is the mark, so no other caller inherits the
 * exemption; an SSE probe through this fetch also carries the probe mark,
 * and any other 4xx answer from the server itself leaves a breadcrumb.
 * Requests to other origins or paths through this fetch (OAuth endpoints)
 * stay unmarked and still report.
 */
export function withRemoteMcpFetchMarking(
  baseFetch: typeof fetch,
  serverUrl: string
): typeof fetch {
  return (input, init) => {
    const markedInit: RequestInit = { ...init };
    if (targetsServer(input, serverUrl)) {
      remoteMcpInits.add(markedInit);
    }
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const probe =
      method === 'GET' && acceptOf(input, init)?.trim().toLowerCase() === EVENT_STREAM_ACCEPT;
    if (probe) {
      mcpSseProbeInits.add(markedInit);
    }
    return baseFetch(input, markedInit);
  };
}

/**
 * True for the one probe answer the reporter exempts: this invocation was a
 * marked SSE probe (its init is in {@link mcpSseProbeInits}) and it answered
 * 405. An unmarked invocation — even a GET to the same URL settling while a
 * probe is in flight — and every other answer still name app code and are
 * reported.
 */
function isMcpSseProbe(context: NetworkErrorContext): boolean {
  const method = context.method ?? 'GET';
  return (
    method === 'GET' &&
    context.status === 405 &&
    context.init !== undefined &&
    mcpSseProbeInits.has(context.init)
  );
}

/**
 * True for an MCP answer the reporter exempts: a marked SSE probe (see
 * {@link isMcpSseProbe}), or any 4xx answer to a marked third-party remote
 * MCP invocation. A 5xx from either, and any answer from an unmarked
 * invocation — even to the same URL — still reports.
 */
export function isExpectedMcpAnswer(context: NetworkErrorContext): boolean {
  return (
    isMcpSseProbe(context) ||
    (context.init !== undefined &&
      remoteMcpInits.has(context.init) &&
      context.status !== undefined &&
      context.status >= 400 &&
      context.status < 500)
  );
}
