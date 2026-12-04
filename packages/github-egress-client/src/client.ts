import type { ServiceTokens } from '@kilocode/service-token-client';
import {
  GITHUB_EGRESS_AUTHORIZATION_HEADER,
  GITHUB_EGRESS_DENIED_EVENT,
  GITHUB_EGRESS_ORGANIZATION_HEADER,
  GITHUB_EGRESS_REFUSAL_HEADER,
  GITHUB_EGRESS_REQUEST_EVENT,
  GITHUB_EGRESS_REQUEST_ID_HEADER,
  githubEgressAudience,
  isGitHubEgressReason,
  type GitHubEgressLogLine,
  type GitHubEgressReason,
} from './contract';
import { GitHubEgressError } from './errors';

/**
 * Above the egress service's 25 s upstream deadline, so the service's own typed answer wins over
 * this client's timeout. It bounds the time to the response headers, not a streamed body.
 */
export const GITHUB_EGRESS_TIMEOUT_MS = 30_000;

/** A lowercase slug, also the scope's permission part: `github-egress-rest:git-token-service`. */
const CALLER_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const ORGANIZATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The network call under the client; `globalThis.fetch` by default. */
export type GitHubEgressTransport = (input: Request, init: RequestInit) => Promise<Response>;

/** What Octokit's `request.fetch` and `createAppAuth` accept as a request function. */
export type GitHubEgressFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type GitHubEgressClientOptions = {
  /** The egress origin, such as `https://egress.example.com`: https, with no path. */
  egressOrigin: string;
  /** The caller's slug; it is the path prefix and the scope's permission part. */
  caller: string;
  /** The Kilo organization UUID the call acts for, as its STS token's `org` claim. */
  organizationId: string;
  /** The STS service-token client; one token is read per call and renewed by that client. */
  serviceTokens: ServiceTokens;
  /** Receives one request line per call and one denial line per failure; never a token. */
  log: (line: GitHubEgressLogLine) => void;
  /** The network transport; tests pass a fake. */
  fetch?: GitHubEgressTransport;
  /** Keeps an STS renewal alive after a Worker or Vercel request ends. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Generates `Kilo-Egress-Request-Id`; `crypto.randomUUID` by default. */
  requestId?: () => string;
  /** Bound on the time to the egress response headers; `GITHUB_EGRESS_TIMEOUT_MS` by default. */
  timeoutMs?: number;
  /** The clock for `duration_ms`; `Date.now` by default. */
  now?: () => number;
};

/** The egress origin without a trailing slash, or a TypeError at construction. */
function egressOriginOf(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError('egressOrigin must be an absolute https URL');
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new TypeError(
      'egressOrigin must be an https origin with no path, query, fragment or credentials'
    );
  }
  return url.origin;
}

/**
 * Returns a `fetch`-shaped function that sends each GitHub request to the egress. The GitHub
 * `Authorization` header and every other caller header pass through unchanged; the client sets
 * `Kilo-Egress-Authorization`, `X-Kilo-Org` and `Kilo-Egress-Request-Id` itself and overwrites
 * any caller value. It never follows a redirect.
 */
export function createGitHubEgressFetch(options: GitHubEgressClientOptions): GitHubEgressFetch {
  const origin = egressOriginOf(options.egressOrigin);
  if (!CALLER_PATTERN.test(options.caller)) {
    throw new TypeError('caller must be a lowercase slug such as git-token-service');
  }
  if (!ORGANIZATION_ID_PATTERN.test(options.organizationId)) {
    throw new TypeError('organizationId must be a UUID');
  }
  const transport =
    options.fetch ?? ((input: Request, init: RequestInit) => globalThis.fetch(input, init));
  const requestId = options.requestId ?? (() => crypto.randomUUID());
  const timeoutMs = options.timeoutMs ?? GITHUB_EGRESS_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const log = options.log;
  const waitUntil = options.waitUntil;

  return async (input, init) => {
    // The caller's request first: this validates the URL and headers and normalizes the body.
    const request = new Request(input, init);
    const target = new URL(request.url);
    const host = target.hostname;
    const startedAt = now();
    const egressRequestId = requestId();
    const audience = githubEgressAudience(host);

    const deny = (
      reason: GitHubEgressReason,
      status: number | null,
      durationMs: number,
      cause?: unknown
    ): GitHubEgressError => {
      log({
        event: GITHUB_EGRESS_DENIED_EVENT,
        egress_request_id: egressRequestId,
        caller: options.caller,
        host,
        method: request.method,
        status,
        reason,
        duration_ms: durationMs,
      });
      return new GitHubEgressError(
        { reason, status, requestId: egressRequestId, caller: options.caller, host },
        cause === undefined ? undefined : { cause }
      );
    };

    if (audience === null || target.protocol !== 'https:' || target.port !== '') {
      throw deny('egress_host_denied', null, Math.max(0, now() - startedAt));
    }

    const token = await options.serviceTokens.get(
      { audience, scope: `${audience}:${options.caller}` },
      waitUntil === undefined ? undefined : { waitUntil }
    );

    const egressUrl = `${origin}/${options.caller}/${host}${target.pathname}${target.search}`;
    const rewritten = new Request(egressUrl, request);
    rewritten.headers.set(GITHUB_EGRESS_AUTHORIZATION_HEADER, `Bearer ${token}`);
    rewritten.headers.set(GITHUB_EGRESS_ORGANIZATION_HEADER, options.organizationId);
    rewritten.headers.set(GITHUB_EGRESS_REQUEST_ID_HEADER, egressRequestId);

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const abort = () => controller.abort();
    if (request.signal.aborted) abort();
    else request.signal.addEventListener('abort', abort, { once: true });

    let response: Response;
    try {
      response = await transport(rewritten, { redirect: 'manual', signal: controller.signal });
    } catch (cause) {
      if (request.signal.aborted) throw cause;
      throw deny(
        timedOut ? 'egress_timeout' : 'egress_unavailable',
        null,
        Math.max(0, now() - startedAt),
        cause
      );
    } finally {
      clearTimeout(timer);
      request.signal.removeEventListener('abort', abort);
    }

    const durationMs = Math.max(0, now() - startedAt);
    log({
      event: GITHUB_EGRESS_REQUEST_EVENT,
      egress_request_id: egressRequestId,
      caller: options.caller,
      host,
      method: request.method,
      status: response.status,
      duration_ms: durationMs,
    });

    const refusal = response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER);
    if (refusal !== null) {
      throw deny(
        isGitHubEgressReason(refusal) ? refusal : 'egress_unavailable',
        response.status,
        durationMs
      );
    }

    // The service echoes the request id on every response. A 502, 503 or 504 without it is the
    // load balancer or a dead service, not GitHub: a forwarded GitHub 5xx carries the echo.
    const answeredByEgress = response.headers.has(GITHUB_EGRESS_REQUEST_ID_HEADER);
    if (
      !answeredByEgress &&
      (response.status === 502 || response.status === 503 || response.status === 504)
    ) {
      throw deny(
        response.status === 504 ? 'egress_timeout' : 'egress_unavailable',
        response.status,
        durationMs
      );
    }

    return response;
  };
}
