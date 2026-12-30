import { randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import {
  GITHUB_EGRESS_AUTHORIZATION_HEADER,
  GITHUB_EGRESS_CALLER_PATTERN,
  GITHUB_EGRESS_DENIED_EVENT,
  GITHUB_EGRESS_ORGANIZATION_HEADER,
  GITHUB_EGRESS_REFUSAL_HEADER,
  GITHUB_EGRESS_REQUEST_EVENT,
  GITHUB_EGRESS_REQUEST_ID_HEADER,
  GITHUB_EGRESS_SERVICE_DEADLINE_MS,
  GITHUB_EGRESS_UUID_PATTERN,
  githubEgressAudience,
  type GitHubEgressAudience,
  type GitHubEgressReason,
} from '@kilocode/github-egress-client/contract';
import type { StsEnvironment } from '@kilocode/sts-contracts';
import { failureResponse, type Verifier, type VerifyResult } from '@kilocode/verify';
import {
  parseTraceContext,
  traceHeaders,
} from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';
import { createLimits, type LimitConfig, type Limits } from './limits';
import { UpstreamError, type Upstream, type UpstreamResponse } from './upstream';

/** Default streamed and declared request body bound (design section 7.6). */
export const DEFAULT_MAX_REQUEST_BYTES = 8 * 1024 * 1024;

/** The request headers that reach GitHub; every other caller header is dropped. */
const FORWARDED_REQUEST_HEADERS = [
  'authorization',
  'accept',
  'content-encoding',
  'content-type',
  'x-github-api-version',
  'if-none-match',
  'if-modified-since',
] as const;
/** The response headers that reach the caller; never `location`, `set-cookie` or encodings. */
const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'etag',
  'last-modified',
  'link',
  'retry-after',
  'x-github-request-id',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'x-ratelimit-resource',
  'x-ratelimit-used',
] as const;

/** URL parsing removes dot segments before a router can see them, so refuse them first. */
const DOT_SEGMENT = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i;
/** An encoded slash or backslash can become a path separator at the origin. */
const ENCODED_SEPARATOR = /%2f|%5c/i;

export type EgressVerifier = {
  environment: StsEnvironment;
  audience: GitHubEgressAudience;
  verifier: Verifier<false>;
};

/** One line per request and, on a refusal, one more with the reason and the stable code. */
export type EgressLogLine = {
  event: typeof GITHUB_EGRESS_REQUEST_EVENT | typeof GITHUB_EGRESS_DENIED_EVENT;
  egress_request_id: string;
  caller: string | null;
  org: string | null;
  host: string | null;
  method: string;
  status: number | null;
  duration_ms: number;
  environment: StsEnvironment | null;
  reason?: GitHubEgressReason;
  code?: string;
};

export type EgressRequest = {
  method: string;
  /** The request target as received, such as `/git-token-service/api.github.com/repos/o/r`. */
  target: string;
  headers: Headers;
  body: Readable | null;
  signal: AbortSignal;
};

export type EgressResponse = {
  status: number;
  headers: Headers;
  body: Readable | null;
};

export type EgressDeps = {
  /** One per STS environment and destination audience the service serves. */
  verifiers: readonly EgressVerifier[];
  forward: Upstream;
  log: (line: EgressLogLine) => void;
  waitUntil: (promise: Promise<unknown>) => void;
  limits: LimitConfig;
  /** Bounds one forwarded request body; defaults to `DEFAULT_MAX_REQUEST_BYTES`. */
  maxRequestBytes?: number;
  /**
   * The overall deadline from request receipt through upstream response headers; defaults to
   * `GITHUB_EGRESS_SERVICE_DEADLINE_MS`.
   */
  requestDeadlineMs?: number;
  now?: () => number;
  requestId?: () => string;
};

type ParsedTarget =
  | { ok: true; caller: string; host: string; audience: GitHubEgressAudience; path: string }
  | { ok: false; status: number; reason: GitHubEgressReason; code: string };

function parseTarget(target: string): ParsedTarget {
  if (target.includes('#')) {
    return { ok: false, status: 400, reason: 'egress_invalid_request', code: 'invalid_target' };
  }
  const question = target.indexOf('?');
  const rawPath = question === -1 ? target : target.slice(0, question);
  const search = question === -1 ? '' : target.slice(question);
  if (!rawPath.startsWith('/') || rawPath.includes('//') || /[\\\t\r\n]/.test(rawPath)) {
    return { ok: false, status: 400, reason: 'egress_invalid_request', code: 'invalid_target' };
  }
  if (DOT_SEGMENT.test(rawPath)) {
    return { ok: false, status: 403, reason: 'egress_host_denied', code: 'path_not_allowed' };
  }
  if (ENCODED_SEPARATOR.test(rawPath)) {
    return { ok: false, status: 403, reason: 'egress_host_denied', code: 'path_not_allowed' };
  }
  const segments = rawPath.slice(1).split('/');
  const caller = segments[0] ?? '';
  const host = segments[1] ?? '';
  if (caller === '' || host === '') {
    return { ok: false, status: 400, reason: 'egress_invalid_request', code: 'invalid_target' };
  }
  if (!GITHUB_EGRESS_CALLER_PATTERN.test(caller)) {
    return { ok: false, status: 400, reason: 'egress_invalid_request', code: 'caller_invalid' };
  }
  const audience = githubEgressAudience(host);
  if (audience === null) {
    return { ok: false, status: 403, reason: 'egress_host_denied', code: 'host_not_allowed' };
  }
  return { ok: true, caller, host, audience, path: `/${segments.slice(2).join('/')}${search}` };
}

function jsonResponse(status: number, body: unknown, headers: Headers): EgressResponse {
  headers.set('content-type', 'application/json');
  return {
    status,
    headers,
    body: Readable.from([Buffer.from(JSON.stringify(body))]),
  };
}

function refusalResponse(
  status: number,
  reason: GitHubEgressReason,
  code: string,
  requestId: string,
  retryAfterSeconds?: number
): EgressResponse {
  const headers = new Headers({
    'cache-control': 'no-store',
    [GITHUB_EGRESS_REFUSAL_HEADER]: reason,
    [GITHUB_EGRESS_REQUEST_ID_HEADER]: requestId,
  });
  if (retryAfterSeconds !== undefined) headers.set('retry-after', String(retryAfterSeconds));
  return jsonResponse(status, { error: code }, headers);
}

/**
 * A request body that fails once it passes `maxBytes` or disagrees with a declared
 * `Content-Length`. It stops reading from the caller stream without destroying it, so `server.ts`
 * can flush the refusal with `Connection: close` before tearing down the socket, and excess bytes
 * never reach a keep-alive upstream connection.
 */
function limitedRequestBody(
  source: Readable,
  maxBytes: number,
  declaredLength: number | null
): {
  body: Readable;
  stop: () => void;
  failure: () => 'request_too_large' | 'content_length_mismatch' | null;
} {
  let sent = 0;
  let failureReason: 'request_too_large' | 'content_length_mismatch' | null = null;
  const onSourceError = (error: Error): void => {
    counter.destroy(error);
  };
  const stop = (): void => {
    source.unpipe(counter);
    source.removeListener('error', onSourceError);
    if (!source.readableEnded) source.pause();
  };
  const counter = new Transform({
    transform(chunk: Buffer | string, _encoding, done) {
      sent += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
      if (sent > maxBytes) {
        failureReason ??= 'request_too_large';
        stop();
        done(new Error('request_too_large'));
        return;
      }
      if (declaredLength !== null && sent > declaredLength) {
        failureReason ??= 'content_length_mismatch';
        stop();
        done(new Error('content_length_mismatch'));
        return;
      }
      done(null, chunk);
    },
    flush(done) {
      if (declaredLength !== null && sent !== declaredLength) {
        failureReason ??= 'content_length_mismatch';
        done(new Error('content_length_mismatch'));
        return;
      }
      done();
    },
  });
  // Guard against an error firing while DNS or setup is pending, before upstream attaches its own
  // listener; upstream inspects `body.destroyed || body.errored` before starting the request.
  counter.on('error', () => undefined);
  source.once('error', onSourceError);
  counter.once('close', stop);
  if (source.destroyed) {
    counter.destroy(source.errored ?? new Error('request_body_destroyed'));
  } else {
    source.pipe(counter);
  }
  return { body: counter, stop, failure: () => failureReason };
}

/** Releases the in-flight slot when the streamed body ends, fails or is closed. */
function releaseOnEnd(
  body: Readable,
  signal: AbortSignal,
  release: () => void,
  onError: () => void,
  onCancel: () => void
): Readable {
  let released = false;
  const settle = (): boolean => {
    if (released) return false;
    released = true;
    release();
    return true;
  };
  const cleanup = (): void => {
    body.removeListener('end', onEnd);
    body.removeListener('error', onErrorEvent);
    body.removeListener('close', onClose);
  };
  const onEnd = (): void => {
    settle();
    cleanup();
  };
  const onErrorEvent = (): void => {
    // A close that lands first already logged the disconnect and ended this exchange.
    if (!settle()) return;
    cleanup();
    // A client disconnect tears the forwarded body down with a pipeline error; that is still
    // a caller cancellation, not an upstream reset.
    if (signal.aborted) onCancel();
    else onError();
  };
  const onClose = (): void => {
    if (!settle()) return;
    cleanup();
    onCancel();
  };
  if (body.destroyed) {
    // The terminal event may have fired before these listeners attached.
    if (settle()) {
      if (body.errored) {
        if (signal.aborted) onCancel();
        else onError();
      } else if (!body.readableEnded) onCancel();
    }
    return body;
  }
  if (body.readableEnded) {
    settle();
    return body;
  }
  body.once('end', onEnd);
  body.once('error', onErrorEvent);
  body.once('close', onClose);
  return body;
}

/**
 * Rejects promptly when the overall deadline aborts, even if the wrapped work stays pending. The
 * thunk is not invoked once the deadline has elapsed, and a value that arrives late is handed to
 * `onLateValue` so a discarded response stream can be torn down.
 */
function beforeDeadline<T>(
  work: () => Promise<T>,
  signal: AbortSignal,
  onLateValue?: (value: T) => void
): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('deadline_exceeded'));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(new Error('deadline_exceeded'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    let pending: Promise<T>;
    try {
      pending = work();
    } catch (error) {
      signal.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(error);
      }
      return;
    }
    pending.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        if (settled) {
          onLateValue?.(value);
          return;
        }
        settled = true;
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(error);
      }
    );
  });
}

/**
 * The egress request handler: authenticates the caller, validates the destination, applies the
 * per-caller and per-organization limits, forwards the request, and writes one log line per
 * request. It never logs a header, body, path or query.
 */
export function createEgress(
  deps: EgressDeps
): (request: EgressRequest) => Promise<EgressResponse> {
  const now = deps.now ?? Date.now;
  const requestIdOf = deps.requestId ?? (() => randomUUID());
  const limits: Limits = createLimits(deps.limits, now);
  const maxRequestBytes = deps.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  const requestDeadlineMs = deps.requestDeadlineMs ?? GITHUB_EGRESS_SERVICE_DEADLINE_MS;

  const handle = async (
    request: EgressRequest,
    signal: AbortSignal,
    deadlineSignal: AbortSignal
  ): Promise<EgressResponse> => {
    const startedAt = now();
    const given = request.headers.get(GITHUB_EGRESS_REQUEST_ID_HEADER);
    const requestId =
      given !== null && GITHUB_EGRESS_UUID_PATTERN.test(given) ? given : requestIdOf();
    const line: Omit<EgressLogLine, 'event'> = {
      egress_request_id: requestId,
      caller: null,
      org: null,
      host: null,
      method: request.method,
      status: null,
      duration_ms: 0,
      environment: null,
    };

    const emitRequest = (status: number | null): void => {
      line.status = status;
      line.duration_ms = Math.max(0, now() - startedAt);
      deps.log({ ...line, event: GITHUB_EGRESS_REQUEST_EVENT });
    };
    const emitDenied = (reason: GitHubEgressReason, code: string): void => {
      deps.log({
        ...line,
        event: GITHUB_EGRESS_DENIED_EVENT,
        reason,
        code,
        duration_ms: Math.max(0, now() - startedAt),
      });
    };
    const refuse = (
      status: number,
      reason: GitHubEgressReason,
      code: string,
      retryAfterSeconds?: number
    ): EgressResponse => {
      emitRequest(status);
      emitDenied(reason, code);
      return refusalResponse(status, reason, code, requestId, retryAfterSeconds);
    };

    if (request.method === 'GET' && request.target === '/healthz') {
      return {
        status: 200,
        headers: new Headers({
          'content-type': 'text/plain;charset=UTF-8',
          'cache-control': 'no-store',
        }),
        body: Readable.from([Buffer.from('ok\n')]),
      };
    }

    const target = parseTarget(request.target);
    if (!target.ok) {
      return refuse(target.status, target.reason, target.code);
    }
    line.host = target.host;

    const organizationHeader = request.headers.get(GITHUB_EGRESS_ORGANIZATION_HEADER);
    if (organizationHeader === null) {
      return refuse(400, 'egress_invalid_request', 'org_missing');
    }
    if (!GITHUB_EGRESS_UUID_PATTERN.test(organizationHeader)) {
      return refuse(400, 'egress_invalid_request', 'org_malformed');
    }
    // One key per organization whatever its case; the client sends lowercase.
    const organizationId = organizationHeader.toLowerCase();

    // A git client compresses some upload-pack bodies; only the codings GitHub can read pass
    // through. Any other value would reach GitHub with a body it cannot decode.
    const contentEncoding = request.headers.get('content-encoding');
    if (contentEncoding !== null) {
      const coding = contentEncoding.trim().toLowerCase();
      if (coding !== 'gzip' && coding !== 'identity') {
        return refuse(400, 'egress_invalid_request', 'content_encoding_not_allowed');
      }
    }

    const authorization = request.headers.get(GITHUB_EGRESS_AUTHORIZATION_HEADER);
    const verifier = deps.verifiers.find(entry => entry.audience === target.audience);
    if (verifier === undefined) {
      return refuse(503, 'egress_unavailable', 'verifier_missing');
    }
    let verified: VerifyResult;
    try {
      verified = await beforeDeadline(
        () =>
          verifier.verifier.verify(
            authorization,
            { issuer: 'sts', scope: `${target.audience}:${target.caller}` },
            { waitUntil: deps.waitUntil }
          ),
        deadlineSignal
      );
    } catch {
      if (deadlineSignal.aborted) {
        return refuse(504, 'egress_timeout', 'upstream_timeout');
      }
      return refuse(503, 'egress_unavailable', 'auth_unavailable');
    }
    if (!verified.ok) {
      const reason: GitHubEgressReason =
        verified.status === 503 ? 'egress_unavailable' : 'egress_auth_rejected';
      const response = failureResponse(verified);
      response.headers.set(GITHUB_EGRESS_REFUSAL_HEADER, reason);
      response.headers.set(GITHUB_EGRESS_REQUEST_ID_HEADER, requestId);
      emitRequest(verified.status);
      emitDenied(reason, verified.reason);
      return {
        status: response.status,
        headers: response.headers,
        body: response.body === null ? null : Readable.fromWeb(response.body),
      };
    }
    if (verified.caller.kind !== 'service' || verified.caller.workload !== target.caller) {
      return refuse(403, 'egress_auth_rejected', 'caller_mismatch');
    }
    // Only an authenticated caller and its organization reach the log; neither is trusted before.
    line.caller = target.caller;
    line.org = organizationId;
    line.environment = verifier.environment;

    const rawContentLength = request.headers.get('content-length');
    let contentLength: string | null = null;
    let declaredLength: number | null = null;
    if (rawContentLength !== null) {
      const trimmed = rawContentLength.trim();
      if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
        return refuse(400, 'egress_invalid_request', 'content_length_invalid');
      }
      declaredLength = Number(trimmed);
      if (declaredLength > maxRequestBytes) {
        return refuse(413, 'egress_invalid_request', 'request_too_large');
      }
      if (request.body === null && declaredLength > 0) {
        return refuse(400, 'egress_invalid_request', 'content_length_mismatch');
      }
      contentLength = trimmed;
    }

    const callerDecision = limits.takeCaller(target.caller);
    if (!callerDecision.allowed) {
      return refuse(
        503,
        'egress_unavailable',
        'rate_limited_caller',
        callerDecision.retryAfterSeconds
      );
    }
    const orgDecision = limits.takeOrg(organizationId);
    if (!orgDecision.allowed) {
      return refuse(503, 'egress_unavailable', 'rate_limited_org', orgDecision.retryAfterSeconds);
    }
    const release = limits.enterCaller(target.caller);
    if (release === null) {
      return refuse(503, 'egress_unavailable', 'busy_caller', 1);
    }

    const forwardHeaders = new Headers({
      'user-agent': `kilo-github-egress (${target.caller})`,
    });
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) forwardHeaders.set(name, value);
    }
    for (const [name, value] of Object.entries(traceHeaders(parseTraceContext(request.headers)))) {
      forwardHeaders.set(name, value);
    }
    if (contentLength !== null) forwardHeaders.set('content-length', contentLength);

    const limitedRequest =
      request.body === null
        ? null
        : limitedRequestBody(request.body, maxRequestBytes, declaredLength);
    let tooLargeLogged = false;
    let upstream: UpstreamResponse;
    try {
      upstream = await beforeDeadline(
        () =>
          deps.forward(
            {
              host: target.host,
              path: target.path,
              method: request.method,
              headers: forwardHeaders,
              body: limitedRequest === null ? null : limitedRequest.body,
              signal,
            },
            {
              responseTooLarge: () => {
                tooLargeLogged = true;
                emitDenied('egress_response_too_large', 'response_too_large');
              },
            }
          ),
        deadlineSignal,
        late => {
          late.body?.destroy();
        }
      );
    } catch (error) {
      release();
      limitedRequest?.stop();
      const bodyFailure = limitedRequest?.failure();
      if (bodyFailure === 'request_too_large') {
        return refuse(413, 'egress_invalid_request', 'request_too_large');
      }
      if (bodyFailure === 'content_length_mismatch') {
        return refuse(400, 'egress_invalid_request', 'content_length_mismatch');
      }
      if (request.signal.aborted) {
        emitRequest(null);
        emitDenied('egress_unavailable', 'caller_aborted');
        return { status: 502, headers: new Headers(), body: null };
      }
      if (deadlineSignal.aborted) {
        return refuse(504, 'egress_timeout', 'upstream_timeout');
      }
      const code = error instanceof UpstreamError ? error.code : 'connection_failed';
      switch (code) {
        case 'destination_denied':
          return refuse(403, 'egress_host_denied', 'destination_denied');
        case 'dns_unavailable':
          return refuse(502, 'egress_unavailable', 'dns_unavailable');
        case 'tls_failed':
          return refuse(502, 'egress_tls_failed', 'tls_failed');
        case 'timeout':
          return refuse(504, 'egress_timeout', 'upstream_timeout');
        case 'aborted':
          emitRequest(null);
          emitDenied('egress_unavailable', 'caller_aborted');
          return { status: 502, headers: new Headers(), body: null };
        default:
          return refuse(502, 'egress_unavailable', 'connect_failed');
      }
    }

    const responseHeaders = new Headers({
      [GITHUB_EGRESS_REQUEST_ID_HEADER]: requestId,
    });
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders.set(name, value);
    }
    emitRequest(upstream.status);
    if (upstream.body === null) {
      release();
      return { status: upstream.status, headers: responseHeaders, body: null };
    }
    return {
      status: upstream.status,
      headers: responseHeaders,
      body: releaseOnEnd(
        upstream.body,
        request.signal,
        release,
        () => {
          // The size cap already wrote its own denial for this exchange.
          if (!tooLargeLogged) emitDenied('egress_unavailable', 'response_reset');
        },
        () => emitDenied('egress_unavailable', 'client_closed')
      ),
    };
  };

  return async request => {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), requestDeadlineMs);
    const signal = AbortSignal.any([request.signal, deadline.signal]);
    try {
      return await handle(request, signal, deadline.signal);
    } finally {
      clearTimeout(timer);
    }
  };
}
