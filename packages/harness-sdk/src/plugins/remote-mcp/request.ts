import type { Deadline, RemoteMcpAbort } from './deadline.js';
import type { RemoteMcpServer } from './server.js';
import {
  assertAllowedDestination,
  assertAllowedResolvedDestination,
  loopbackOriginOf,
  type DestinationPolicy,
  type ResolvedDestination,
} from './url.js';

/**
 * The request seam of the remote MCP plugin: the request shape, destination
 * policy, redirect refusal, and headers; the deadline it is bounded by lives
 * in `deadline.ts`, and the `fetch` wrapper lives in `http.ts`.
 *
 * Everything here exists because the plugin runs where a platform's own types
 * are not available. `tsconfig.json` sets `"lib": ["esnext"]` and `"types": []`,
 * so the parts of the runtime this file uses are declared, exactly as
 * `plugins/fetch/web.ts` declares its own. The `fetch` is never read off a
 * global — it is handed in, so the same plugin runs in a browser, on Node, in a
 * Worker and in a mobile app.
 */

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

/** A runtime's `fetch`, as the caller hands it over. */
type RemoteMcpFetch = (url: string | URL, init?: RemoteMcpRequest) => Promise<Response>;

/** Resolves a hostname to every address it answers with, within one signal. */
type RemoteMcpHostResolver = (
  hostname: string,
  signal: RemoteMcpAbort
) => Promise<readonly string[]>;

/** A validated hostname and the frozen addresses it resolved to. */
type RemoteMcpPinnedDestination = ResolvedDestination;

/** A runtime's `fetch` that connects only to the validated destination addresses. */
type RemoteMcpPinnedFetch = (
  url: string,
  init: RemoteMcpRequest | undefined,
  target: RemoteMcpPinnedDestination
) => Promise<Response>;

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
  /**
   * Fetches using the validated resolved addresses rather than resolving the
   * hostname again. Required whenever `resolveHostAddresses` can answer for a
   * request hostname.
   */
  fetchPinned?: RemoteMcpPinnedFetch;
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

const parseUrl = (value: string): URL | undefined => {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
};

interface DestinationPinning {
  readonly canPin: boolean;
}

interface ValidatedDestination {
  readonly url: URL;
  readonly pinned: RemoteMcpPinnedDestination | undefined;
}

/**
 * Parses a destination URL, requires `http:` or `https:`, applies the
 * destination policy, and strips its fragment. Shared by outbound requests and
 * OAuth authorization redirects, which must follow the same policy.
 *
 * When `pinning.canPin` is false and a resolver is configured, a hostname that
 * needs resolution is refused before the resolver runs: validating addresses
 * that the outbound connection will not use would leave it free to resolve the
 * hostname again.
 */
const parseRequestUrl = (requested: string | URL): URL => {
  const parsed = parseUrl(typeof requested === 'string' ? requested : requested.href);
  if (parsed === undefined) {
    throw new Error('remote MCP request URL is invalid');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`remote MCP request must use http or https (${parsed.protocol})`);
  }
  return parsed;
};

const assertPinningAvailable = (
  parsed: URL,
  policy: DestinationPolicy,
  pinning: DestinationPinning | undefined
): void => {
  if (pinning?.canPin !== false || policy.resolveHostAddresses === undefined) {
    return;
  }
  const hostname = assertAllowedDestination(parsed, policy.loopbackOrigin);
  if (hostname !== undefined) {
    throw new Error(`remote MCP request host requires a pinned fetch (${hostname})`);
  }
};

const validatedDestination = async (
  requested: string | URL,
  policy: DestinationPolicy,
  pinning?: DestinationPinning
): Promise<ValidatedDestination> => {
  const parsed = parseRequestUrl(requested);
  assertPinningAvailable(parsed, policy, pinning);
  const pinned = await assertAllowedResolvedDestination(parsed, policy);
  parsed.hash = '';
  return { url: parsed, pinned };
};

const validatedDestinationUrl = async (
  requested: string | URL,
  policy: DestinationPolicy
): Promise<URL> => {
  const destination = await validatedDestination(requested, policy);
  return destination.url;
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

const destinationPolicyFor = (
  host: RemoteMcpFetchHost,
  deadline: Deadline,
  serverUrl?: string
): DestinationPolicy => ({
  loopbackOrigin: loopbackOriginOf(serverUrl),
  resolveHostAddresses: host.resolveHostAddresses?.bind(host),
  signal: deadline.signal,
});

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
  RemoteMcpFetch,
  RemoteMcpFetchHost,
  RemoteMcpHostResolver,
  RemoteMcpPinnedDestination,
  RemoteMcpPinnedFetch,
  RemoteMcpRequest,
};
export {
  defaultCallTimeoutMs,
  defaultTimeoutMs,
  destinationPolicyFor,
  discard,
  headersFor,
  redirected,
  validatedDestination,
  validatedDestinationUrl,
};
