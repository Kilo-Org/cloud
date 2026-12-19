import type { RemoteMcpServer } from './server.js';
import {
  assertAllowedResolvedDestination,
  loopbackOriginOf,
  type DestinationPolicy,
} from './url.js';

/**
 * The runtime seam of the remote MCP plugin: the deadline, the request, and the
 * headers it carries.
 *
 * Everything here exists because the plugin runs where a platform's own types
 * are not available. `tsconfig.json` sets `"lib": ["esnext"]` and `"types": []`,
 * so the parts of the runtime this file uses are declared, exactly as
 * `plugins/fetch/web.ts` declares its own. The `fetch` is never read off a
 * global — it is handed in, so the same plugin runs in a browser, on Node, in a
 * Worker and in a mobile app.
 */

/**
 * The part of a runtime's `AbortSignal` this plugin uses.
 *
 * React Native's is `abort-controller`, which has neither
 * `AbortSignal.timeout` nor `AbortSignal.any`, so the deadline is built by hand
 * below. The two methods are optional because a runtime without them still
 * gets a bounded request; it simply cannot be cancelled early.
 */
interface RemoteMcpAbort {
  readonly aborted: boolean;
  addEventListener?(type: 'abort', listener: () => void): void;
  removeEventListener?(type: 'abort', listener: () => void): void;
}

interface RemoteMcpAbortController {
  readonly signal: RemoteMcpAbort;
  abort(): void;
}

/**
 * The members of a request this plugin writes.
 *
 * A reply is never read here: the client library reads it. That is why the
 * reply type is the library's own and not something declared here.
 */
interface RemoteMcpRequest {
  readonly method?: string;
  readonly headers?: unknown;
  readonly body?: unknown;
  readonly signal?: RemoteMcpAbort | null;
  readonly redirect?: string;
  readonly credentials?: string;
}

declare const AbortController: new () => RemoteMcpAbortController;
declare const setTimeout: (handler: () => void, timeoutMs: number) => unknown;
declare const clearTimeout: (handle: unknown) => void;

/** A runtime's `fetch`, as the caller hands it over. */
type RemoteMcpFetch = (url: string | URL, init?: RemoteMcpRequest) => Promise<Response>;

/** Resolves a hostname to every address it answers with, within one signal. */
type RemoteMcpHostResolver = (
  hostname: string,
  signal: RemoteMcpAbort
) => Promise<readonly string[]>;

/**
 * The caller of that `fetch`.
 *
 * The whole object is passed to `bounded` rather than the method, because a
 * method taken off its receiver is unbound: the runtime would receive it with
 * no object behind it.
 */
interface RemoteMcpFetchHost {
  fetch(url: string | URL, init?: RemoteMcpRequest): Promise<Response>;
  /**
   * Resolves a hostname to every address it answers with, when the runtime can
   * do so. Each address is checked against the destination policy before the
   * request is handed to `fetch`.
   */
  resolveHostAddresses?: RemoteMcpHostResolver;
}

/** How long discovery may take when the caller names no deadline. */
const defaultTimeoutMs = 15_000;

/**
 * How long one call may take when the caller names no deadline. It must stay
 * above the 15 seconds a remote tool is waited on inline (`tools.ts`): the
 * session backgrounds a call at that point, and a deadline that ends at the
 * same moment would fail the call instead of letting it answer.
 */
const defaultCallTimeoutMs = 60_000;

/** One deadline, and the ways it ends. */
interface Deadline {
  readonly signal: RemoteMcpAbort;
  abort: () => void;
  /** Joins a signal to the deadline until `stop`. A signal joined twice is joined once. */
  link: (signal: RemoteMcpAbort) => void;
  /** Takes one joined signal back off without ending the deadline. */
  unlink: (signal: RemoteMcpAbort) => void;
  stop: () => void;
}

/**
 * The deadline every request of one operation shares. React Native's
 * `AbortSignal` lacks `timeout` and `any`, so the timer and joined signals are
 * linked by hand; release clears both, leaving nothing running or listening.
 */
const makeDeadline = (timeoutMs?: number, caller?: RemoteMcpAbort): Deadline => {
  const controller = new AbortController();
  const abort = (): void => {
    controller.abort();
  };
  const timer = timeoutMs === undefined ? undefined : setTimeout(abort, timeoutMs);
  const linked = new Set<RemoteMcpAbort>();
  const link = (signal: RemoteMcpAbort): void => {
    if (linked.has(signal)) {
      return;
    }
    linked.add(signal);
    signal.addEventListener?.('abort', abort);
    if (signal.aborted) {
      abort();
    }
  };
  const unlink = (signal: RemoteMcpAbort): void => {
    linked.delete(signal);
    signal.removeEventListener?.('abort', abort);
  };
  if (caller !== undefined) {
    link(caller);
  }
  return {
    signal: controller.signal,
    abort,
    link,
    unlink,
    stop: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      for (const signal of linked) {
        signal.removeEventListener?.('abort', abort);
      }
      linked.clear();
    },
  };
};

const parseUrl = (value: string): URL | undefined => {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
};

/**
 * Parses a destination URL, requires `http:` or `https:`, applies the
 * destination policy, and strips its fragment. Shared by outbound requests and
 * OAuth authorization redirects, which must follow the same policy.
 */
const validatedDestinationUrl = async (
  requested: string | URL,
  policy: DestinationPolicy
): Promise<URL> => {
  const parsed = parseUrl(typeof requested === 'string' ? requested : requested.href);
  if (parsed === undefined) {
    throw new Error('remote MCP request URL is invalid');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`remote MCP request must use http or https (${parsed.protocol})`);
  }
  await assertAllowedResolvedDestination(parsed, policy);
  parsed.hash = '';
  return parsed;
};

/** A response URL without its fragment, or `undefined` when it cannot be parsed. */
const canonicalResponseUrl = (value: string): string | undefined => {
  const parsed = parseUrl(value);
  if (parsed === undefined) {
    return undefined;
  }
  parsed.hash = '';
  return parsed.href;
};

/**
 * Whether a reply came from a URL other than the one requested: a 3xx from
 * `redirect: 'manual'`, an opaque redirect, or a `fetch` that ignored the
 * option, followed the redirect and answered with the final URL.
 */
const redirected = (response: Response, asked: string): boolean => {
  if (
    response.type === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400 && response.status !== 304) ||
    response.redirected
  ) {
    return true;
  }
  if (typeof response.url !== 'string' || response.url.length === 0) {
    return false;
  }
  return canonicalResponseUrl(response.url) !== asked;
};

/** Releases the body of a reply this file refuses, so its connection is not held open. */
const discard = (response: Response): void => {
  try {
    const { body } = response;
    if (body === null || body === undefined) {
      return;
    }
    void Promise.resolve(body.cancel()).catch(() => {});
  } catch {
    // The body is already settled or the runtime has no cancellable stream.
  }
};

/**
 * The `fetch` the transport is given: the caller's, under the deadline.
 *
 * The library's own signal is joined to the deadline, which is the signal the
 * request carries. That signal is how `close()` stops a stream that is still
 * open, and `fetch` resolves when the headers arrive, before the body is read.
 * So the link stays until the operation ends (`stop`), not until the request
 * resolves: removing it earlier would leave the server sending into nothing.
 * Requests must use HTTP(S). Redirects are not followed: `manual` returns the
 * 3xx or opaque redirect uniformly across runtimes, and the reply is refused
 * before the transport reads it.
 */
const destinationPolicyFor = (
  host: RemoteMcpFetchHost,
  deadline: Deadline,
  serverUrl?: string
): DestinationPolicy => ({
  loopbackOrigin: loopbackOriginOf(serverUrl),
  resolveHostAddresses: host.resolveHostAddresses?.bind(host),
  signal: deadline.signal,
});

const bounded = (
  host: RemoteMcpFetchHost,
  deadline: Deadline,
  serverUrl?: string
): RemoteMcpFetch => {
  const policy = destinationPolicyFor(host, deadline, serverUrl);
  return async (url, init) => {
    const upstream = init?.signal;
    if (upstream !== undefined && upstream !== null) {
      deadline.link(upstream);
    }
    const asked = await validatedDestinationUrl(url, policy);
    const response = await host.fetch(asked.href, {
      ...init,
      signal: deadline.signal,
      redirect: 'manual',
      credentials: 'omit',
    });
    if (redirected(response, asked.href)) {
      discard(response);
      throw new Error(`remote MCP request was redirected (${String(response.status)})`);
    }
    return response;
  };
};

/**
 * What one request carries.
 *
 * The credential arrives already formatted, so the token itself is never a
 * value this file holds, compares or writes down: it is read from the accessor,
 * rendered into the header, and gone.
 */
const headersFor = (
  server: RemoteMcpServer,
  credential: Readonly<Record<string, string>>
): Readonly<Record<string, string>> => ({ ...server.headers, ...credential });

export type {
  Deadline,
  RemoteMcpAbort,
  RemoteMcpFetch,
  RemoteMcpFetchHost,
  RemoteMcpHostResolver,
  RemoteMcpRequest,
};
export {
  bounded,
  defaultCallTimeoutMs,
  defaultTimeoutMs,
  destinationPolicyFor,
  discard,
  headersFor,
  makeDeadline,
  validatedDestinationUrl,
};
