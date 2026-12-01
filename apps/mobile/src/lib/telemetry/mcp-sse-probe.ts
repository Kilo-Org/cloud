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
 * SDK already sends and records it while it is in flight; the reporter
 * (`install-error-reporting.ts`) exempts only a marked probe. Deliberately
 * dependency-light — the chat modules and their node tests import it, so it
 * must never pull in the Sentry adapter.
 */

import { type NetworkErrorContext } from '@/lib/telemetry/network-errors';
import { requestUrlString } from '@/lib/telemetry/request-target';

/**
 * In-flight marked probes, by request URL: how many to that URL have not
 * answered yet. Keyed by URL because that is all the reporter's context
 * carries; the method and answer are checked beside the mark.
 */
const mcpSseProbes = new Map<string, number>();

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
 * reporter. Nothing on the wire changes: the mark is set from the request
 * the SDK already sends, and no other caller inherits the exemption.
 */
export function withMcpSseProbeMarking(baseFetch: typeof fetch): typeof fetch {
  return async (input, init) => {
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const probe =
      method === 'GET' && acceptOf(input, init)?.trim().toLowerCase() === EVENT_STREAM_ACCEPT;
    if (!probe) {
      return baseFetch(input, init);
    }
    const url = requestUrlString(input);
    mcpSseProbes.set(url, (mcpSseProbes.get(url) ?? 0) + 1);
    try {
      return await baseFetch(input, init);
    } finally {
      const remaining = (mcpSseProbes.get(url) ?? 1) - 1;
      if (remaining <= 0) {
        mcpSseProbes.delete(url);
      } else {
        mcpSseProbes.set(url, remaining);
      }
    }
  };
}

/**
 * True for the one MCP answer the reporter exempts: a marked SSE probe
 * answered 405. An unmarked request — even a GET to the same URL — and
 * every other answer still name app code and are reported.
 */
export function isMcpSseProbe(context: NetworkErrorContext): boolean {
  const method = context.method ?? 'GET';
  return method === 'GET' && context.status === 405 && mcpSseProbes.has(context.url);
}
