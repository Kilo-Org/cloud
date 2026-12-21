import type { ServiceTokens } from '@kilocode/service-token-client';
import {
  GITHUB_EGRESS_AUTHORIZATION_HEADER,
  GITHUB_EGRESS_CLIENT_FAILED_EVENT,
  GITHUB_EGRESS_DENIED_EVENT,
  GITHUB_EGRESS_ORGANIZATION_HEADER,
  GITHUB_EGRESS_REFUSAL_HEADER,
  GITHUB_EGRESS_REQUEST_EVENT,
  GITHUB_EGRESS_REQUEST_ID_HEADER,
  githubEgressAudience,
  isGitHubEgressReason,
  type GitHubEgressClientFailedLog,
  type GitHubEgressClientFailureCode,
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

/**
 * A `fetch` replacement. Use it as `fetch`, or as Octokit's `request: { fetch }` option. Octokit's
 * `createAppAuth` takes a request function instead, so wrap the client first:
 * `request.defaults({ request: { fetch: client } })`.
 */
export type GitHubEgressFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type GitHubEgressClientOptions = {
  /** The egress origin, such as `https://egress.example.com`: https, with no path. */
  egressOrigin: string;
  /** The caller's slug; it is the path prefix and the scope's permission part. */
  caller: string;
  /**
   * The Kilo organization UUID the call acts for. The egress logs and rate-limits by it; v1 does
   * not bind the STS token to it.
   */
  organizationId: string;
  /** The STS service-token client; one token is read per call and renewed by that client. */
  serviceTokens: ServiceTokens;
  /**
   * Receives one request line per call, one denial line per failure and one local-failure line per
   * failed configuration, request or token read; never a token.
   */
  log: (line: GitHubEgressLogLine) => void;
  /** The network transport; tests pass a fake. */
  fetch?: GitHubEgressTransport;
  /** Keeps an STS renewal alive after a Worker or Vercel request ends. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Generates `Kilo-Egress-Request-Id`; `crypto.randomUUID` by default. Use a UUID: the egress
   * logs and echoes the id only when it is one. */
  requestId?: () => string;
  /** Bound on the time to the egress response headers; `GITHUB_EGRESS_TIMEOUT_MS` by default. */
  timeoutMs?: number;
  /** The clock for `duration_ms`; `Date.now` by default. */
  now?: () => number;
};

type ClientFailureFields = {
  /** The caller slug only when it passed validation. */
  caller?: string;
  /** The GitHub host and method only after the request passed validation. */
  host?: string;
  method?: string;
  egress_request_id?: string;
  duration_ms?: number;
};

/**
 * Calls the caller's log sink. Logging is best effort: a sink failure never changes the request
 * result, skips cleanup or replaces the error that caused the line.
 */
function logSafely(log: (line: GitHubEgressLogLine) => void, line: GitHubEgressLogLine): void {
  try {
    log(line);
  } catch {
    // The request result is the result.
  }
}

/**
 * Logs a local failure before an egress response exists. The line carries only stable codes and
 * validated fields, never input, a cause or a token.
 */
function emitClientFailure(
  log: (line: GitHubEgressLogLine) => void,
  code: GitHubEgressClientFailureCode,
  fields: ClientFailureFields = {}
): void {
  const line: GitHubEgressClientFailedLog = {
    event: GITHUB_EGRESS_CLIENT_FAILED_EVENT,
    code,
    duration_ms: fields.duration_ms ?? 0,
  };
  if (fields.caller !== undefined) line.caller = fields.caller;
  if (fields.host !== undefined) line.host = fields.host;
  if (fields.method !== undefined) line.method = fields.method;
  if (fields.egress_request_id !== undefined) line.egress_request_id = fields.egress_request_id;
  logSafely(log, line);
}

/** The caller's abort reason, with a fallback only when the runtime leaves it unset. */
function abortReason(signal: AbortSignal): unknown {
  return signal.reason === undefined
    ? new DOMException('The caller aborted the request', 'AbortError')
    : signal.reason;
}

/**
 * Settles with `promise`, or rejects with the caller's abort reason. The promise itself is never
 * cancelled: a shared token read keeps running for the next caller. The abort listener is removed
 * on every settlement.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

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
 * Releases an error response body without waiting for it. Some runtimes stall a cancel on a
 * streamed body, and the typed refusal must not wait for that cleanup: the refusal is the result.
 */
function discardBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // The refusal is the result.
  }
}

/** Keeps the caller's abort linked to the body and releases that link when the body ends. */
function bodyWithCallerAbort(
  body: ReadableStream<Uint8Array>,
  release: () => void
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });
}

/**
 * Returns a `fetch`-shaped function that sends each GitHub request to the egress. The GitHub
 * `Authorization` header and every other caller header pass through unchanged; the client sets
 * `Kilo-Egress-Authorization`, `X-Kilo-Org` and `Kilo-Egress-Request-Id` itself and overwrites
 * any caller value. It never follows a redirect. A caller abort stays linked to the response body
 * until the body ends.
 */
export function createGitHubEgressFetch(options: GitHubEgressClientOptions): GitHubEgressFetch {
  let origin: string;
  try {
    origin = egressOriginOf(options.egressOrigin);
  } catch (error) {
    emitClientFailure(options.log, 'egress_invalid_configuration');
    throw error;
  }
  const invalidConfiguration = (message: string): never => {
    emitClientFailure(options.log, 'egress_invalid_configuration');
    throw new TypeError(message);
  };
  if (!CALLER_PATTERN.test(options.caller)) {
    invalidConfiguration('caller must be a lowercase slug such as git-token-service');
  }
  if (!ORGANIZATION_ID_PATTERN.test(options.organizationId)) {
    invalidConfiguration('organizationId must be a UUID');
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
    let request: Request;
    try {
      request = new Request(input, init);
    } catch (error) {
      emitClientFailure(log, 'egress_invalid_request', { caller: options.caller });
      throw error;
    }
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
      logSafely(log, {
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

    const callerSignal = request.signal;
    if (callerSignal.aborted) throw abortReason(callerSignal);

    let tokenRead: Promise<string> | null = null;
    let token: string;
    try {
      tokenRead = options.serviceTokens.get(
        { audience, scope: `${audience}:${options.caller}` },
        waitUntil === undefined ? undefined : { waitUntil }
      );
      token = await untilAborted(tokenRead, callerSignal);
    } catch (error) {
      if (tokenRead !== null && callerSignal.aborted) {
        // The caller stops waiting, but the read is shared with other callers. Keep it alive
        // after this request ends and count a late failure once.
        const settled = tokenRead.then(
          () => undefined,
          () => {
            emitClientFailure(log, 'egress_token_unavailable', {
              caller: options.caller,
              host,
              method: request.method,
              egress_request_id: egressRequestId,
              duration_ms: Math.max(0, now() - startedAt),
            });
          }
        );
        waitUntil?.(settled);
        throw abortReason(callerSignal);
      }
      if (callerSignal.aborted) throw abortReason(callerSignal);
      emitClientFailure(log, 'egress_token_unavailable', {
        caller: options.caller,
        host,
        method: request.method,
        egress_request_id: egressRequestId,
        duration_ms: Math.max(0, now() - startedAt),
      });
      throw error;
    }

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
    const onCallerAbort = () => controller.abort(callerSignal.reason);
    const releaseCallerSignal = () => callerSignal.removeEventListener('abort', onCallerAbort);
    if (callerSignal.aborted) onCallerAbort();
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });

    let response: Response;
    try {
      response = await transport(rewritten, { redirect: 'manual', signal: controller.signal });
    } catch (error) {
      releaseCallerSignal();
      clearTimeout(timer);
      if (callerSignal.aborted) throw abortReason(callerSignal);
      throw deny(
        timedOut ? 'egress_timeout' : 'egress_unavailable',
        null,
        Math.max(0, now() - startedAt),
        error
      );
    }
    clearTimeout(timer);

    const durationMs = Math.max(0, now() - startedAt);
    logSafely(log, {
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
      releaseCallerSignal();
      discardBody(response);
      throw deny(
        isGitHubEgressReason(refusal) ? refusal : 'egress_unavailable',
        response.status,
        durationMs
      );
    }

    // The service echoes this call's request id on every response. A 502, 503 or 504 without that
    // exact echo is the load balancer or a dead service, not GitHub: a forwarded GitHub 5xx
    // carries the same id.
    const echoedRequestId = response.headers.get(GITHUB_EGRESS_REQUEST_ID_HEADER);
    if (
      echoedRequestId !== egressRequestId &&
      (response.status === 502 || response.status === 503 || response.status === 504)
    ) {
      releaseCallerSignal();
      discardBody(response);
      throw deny(
        response.status === 504 ? 'egress_timeout' : 'egress_unavailable',
        response.status,
        durationMs
      );
    }

    if (response.body === null) {
      releaseCallerSignal();
      return response;
    }
    return new Response(bodyWithCallerAbort(response.body, releaseCallerSignal), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
