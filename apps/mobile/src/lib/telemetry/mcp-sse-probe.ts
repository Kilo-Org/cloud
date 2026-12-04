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
 * invocation with an unmarked init, so it still reports. Deliberately
 * dependency-light — the chat modules and their node tests import it, so it
 * must never pull in the Sentry adapter.
 */

import { type NetworkErrorContext } from '@/lib/telemetry/network-errors';

/**
 * The init objects of marked probe invocations. Weak, so a mark lives
 * exactly as long as the invocation that carries it — an abort or a throw
 * needs no cleanup, and simultaneous probes never share a mark.
 */
const mcpSseProbeInits = new WeakSet<RequestInit>();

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
 * True for the one MCP answer the reporter exempts: this invocation was a
 * marked SSE probe (its init is in {@link mcpSseProbeInits}) and it answered
 * 405. An unmarked invocation — even a GET to the same URL settling while a
 * probe is in flight — and every other answer still name app code and are
 * reported.
 */
export function isMcpSseProbe(context: NetworkErrorContext): boolean {
  const method = context.method ?? 'GET';
  return (
    method === 'GET' &&
    context.status === 405 &&
    context.init !== undefined &&
    mcpSseProbeInits.has(context.init)
  );
}
