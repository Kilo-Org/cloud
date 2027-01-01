import { makeDeadline, type Deadline, type RemoteMcpAbort } from './deadline.js';
import {
  destinationPolicyFor,
  discard,
  redirected,
  validatedDestination,
  validatedDestinationUrl,
  type RemoteMcpFetch,
  type RemoteMcpFetchHost,
  type RemoteMcpPinnedDestination,
  type RemoteMcpPinnedFetch,
  type RemoteMcpRequest,
} from './request.js';
import type { DestinationPolicy } from './url.js';

/**
 * The `fetch` the transport is given, and the response body wrapper that
 * releases a request deadline. Request shapes, destination checks and headers
 * live in `request.ts`; the shared deadline lives in `deadline.ts`.
 */

/** The part of a response body a runtime may expose without a typed stream. */
interface StreamReader {
  read(): Promise<
    | { readonly done: false; readonly value: Uint8Array }
    | { readonly done: true; readonly value?: Uint8Array }
  >;
  cancel(reason?: unknown): Promise<void>;
}

/** The most one reply may hold. The client library reads a reply whole. */
const maxReplyBytes = 16 * 1024 * 1024;

const tooLarge = (): Error => new Error(`remote MCP reply exceeded ${String(maxReplyBytes)} bytes`);

/** The same reader, failing once the body has held more than one reply may. */
const boundedReader = (reader: StreamReader): StreamReader => {
  let received = 0;
  return {
    read: async () => {
      const chunk = await reader.read();
      received += chunk.done ? 0 : chunk.value.byteLength;
      if (received > maxReplyBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      return chunk;
    },
    cancel: reason => reader.cancel(reason),
  };
};

/**
 * Bounds a reply's body, releases a request deadline once the body ends,
 * cancelling or failing, and releases one whose response carried no body.
 */
const releaseAfterBody = (response: Response, release: () => void): Response => {
  const { body } = response;
  if (
    body === null ||
    body === undefined ||
    typeof body.getReader !== 'function' ||
    typeof ReadableStream !== 'function'
  ) {
    release();
    return response;
  }
  const reader = boundedReader(body.getReader());
  let released = false;
  const finish = (): void => {
    if (released) {
      return;
    }
    released = true;
    release();
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(chunk.value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

/** Refuses a reply that declares too large a body, and bounds every other. */
const boundedReply = (response: Response, release: () => void): Response => {
  if (Number(response.headers.get('content-length')) > maxReplyBytes) {
    discard(response);
    throw tooLarge();
  }
  return releaseAfterBody(response, release);
};

/** A per-request child deadline, when the caller signal can be linked. */
const childDeadline = (
  upstream: RemoteMcpAbort | undefined,
  deadline: Deadline
): Deadline | undefined => {
  if (
    upstream === undefined ||
    upstream === deadline.signal ||
    typeof deadline.signal.addEventListener !== 'function'
  ) {
    return undefined;
  }
  const child = makeDeadline(undefined, deadline.signal);
  child.link(upstream);
  return child;
};

interface RequestContext {
  readonly signal: RemoteMcpAbort;
  readonly policy: DestinationPolicy;
  readonly release: () => void;
  readonly wrap: (response: Response) => Response;
  readonly fetchPinned: RemoteMcpPinnedFetch | undefined;
}

const requestContextFor = (
  upstream: RemoteMcpAbort | undefined,
  deadline: Deadline,
  policy: DestinationPolicy
): Omit<RequestContext, 'fetchPinned'> => {
  const child = childDeadline(upstream, deadline);
  const signal = child?.signal ?? deadline.signal;
  const release = (): void => {
    child?.stop();
  };
  return {
    signal,
    policy: child === undefined ? policy : { ...policy, signal },
    release,
    wrap: response => boundedReply(response, release),
  };
};

interface RequestTarget {
  readonly url: string | URL;
  readonly init: RemoteMcpRequest | undefined;
}

type ValidatedDestination = Awaited<ReturnType<typeof validatedDestination>>;

const sendRequest = async (input: {
  readonly host: RemoteMcpFetchHost;
  readonly asked: ValidatedDestination;
  readonly init: RemoteMcpRequest;
  readonly fetchPinned: RemoteMcpPinnedFetch | undefined;
}): Promise<Response> => {
  const { host, asked, init, fetchPinned } = input;
  if (asked.pinned === undefined) {
    return host.fetch(asked.url.href, init);
  }
  if (fetchPinned === undefined) {
    throw new Error('remote MCP validated destination has no pinned fetch');
  }
  return fetchPinned(asked.url.href, init, asked.pinned);
};

const checkedFetch = async (
  host: RemoteMcpFetchHost,
  target: RequestTarget,
  context: RequestContext
): Promise<Response> => {
  const { policy, signal, fetchPinned } = context;
  const { init, url } = target;
  const asked = await validatedDestination(url, policy, { canPin: fetchPinned !== undefined });
  const requestInit: RemoteMcpRequest = {
    ...init,
    signal,
    redirect: 'manual',
    credentials: 'omit',
  };
  const response = await sendRequest({ host, asked, init: requestInit, fetchPinned });
  if (redirected(response, asked.url.href)) {
    discard(response);
    throw new Error(`remote MCP request was redirected (${String(response.status)})`);
  }
  return response;
};

/**
 * The `fetch` the transport is given: the caller's, under the deadline.
 *
 * A request that carries its own signal gets a child deadline joined to both
 * the shared deadline and that signal, so cancelling one request cannot cancel
 * the shared deadline (and a pooled connection cannot be poisoned by a stale
 * request signal). The child stays linked while a response body streams and is
 * released when the body ends or the request fails, so per-request signals do
 * not accumulate for the shared deadline's whole life. Requests without their
 * own signal use the shared signal directly. Requests must use HTTP(S).
 * Redirects are not followed: `manual` returns the 3xx or opaque redirect
 * uniformly across runtimes, and the reply is refused before the transport
 * reads it.
 */
const bounded = (
  host: RemoteMcpFetchHost,
  deadline: Deadline,
  serverUrl?: string
): RemoteMcpFetch => {
  const policy = destinationPolicyFor(host, deadline, serverUrl);
  const fetchPinned = host.fetchPinned?.bind(host);
  return async (url, init) => {
    const context = {
      ...requestContextFor(init?.signal ?? undefined, deadline, policy),
      fetchPinned,
    };
    try {
      const response = await checkedFetch(host, { url, init }, context);
      return context.wrap(response);
    } catch (error) {
      context.release();
      throw error;
    }
  };
};

export type {
  Deadline,
  RemoteMcpAbort,
  RemoteMcpFetch,
  RemoteMcpFetchHost,
  RemoteMcpPinnedDestination,
  RemoteMcpPinnedFetch,
  RemoteMcpRequest,
};
export type { RemoteMcpHostResolver } from './request.js';
export { defaultCallTimeoutMs, defaultTimeoutMs, headersFor } from './request.js';
export {
  bounded,
  destinationPolicyFor,
  discard,
  makeDeadline,
  redirected,
  validatedDestination,
  validatedDestinationUrl,
};
