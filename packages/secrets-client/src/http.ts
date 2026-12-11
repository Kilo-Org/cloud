import {
  BundleResultSchema,
  STS_BUNDLE_HTTP_PATH,
  STS_FETCHED_AT_HEADER,
  STS_STALE_HEADER,
  bundleResultHttpStatus,
  type BundleRequest,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import {
  FIRST_LOAD_DEADLINE_MS,
  PendingIdentityDenialError,
  createSecrets,
  type BundleAnswer,
} from './client';
import { SecretTransportError } from './errors';
import type { Secrets } from './types';

/**
 * One HTTP request may outlive the attempt that sent it: a fill of an empty bundle object can
 * take most of the first-load window, and its answer still lands after the client has started
 * a newer attempt. Both tries of one attempt share this deadline.
 */
const REQUEST_TIMEOUT_MS = FIRST_LOAD_DEADLINE_MS;
/** A retry the source confirmed is not a denial: the attempt ran out of time instead. */
const RETRY_DEADLINE_MESSAGE = 'STS bundle retry exceeded request deadline';
/** The source has not said whether it dropped the refused token by the attempt's deadline. */
const INVALIDATION_TIMED_OUT = Symbol('invalidation timed out');

const FetchedAtSchema = z.iso.datetime();

/**
 * Returns the caller's identity token for one attempt. `invalidate`, when the source caches
 * tokens it did not obtain itself, hears of every token STS refused: it drops one it took from
 * that cache, or notes that another request already replaced it, and says whether the attempt
 * may ask once more for a different one.
 */
export type IdentityTokenSource = {
  (): string | Promise<string>;
  invalidate?: (token: string) => Promise<boolean>;
};

export type HttpSecretsOptions = {
  /** Base URL of the STS Worker, for example `https://sts.kiloapps.io`. */
  stsUrl: string;
  /** Returns the caller's identity token for one attempt, for example a GitHub OIDC token. */
  getIdentityToken: IdentityTokenSource;
  fetch?: typeof fetch;
};

/**
 * Reads the bundle over `POST /v1/bundle` for runtimes outside the Cloudflare account. A token
 * provider that fails or returns an empty token is a retryable failure, so the client keeps
 * serving the bundle it holds. When STS answers `identity_rejected`, the identity source hears
 * of it through `invalidate`; when it drops a token it took from a shared cache, or a concurrent
 * request already replaced one, the same attempt asks once more with a different one. Both tries
 * share one request deadline, and a refusal of the second token reaches `invalidate` too. Once
 * the source confirmed the drop, the explicit denial outlives every later failure of that
 * attempt — a deadline, an identity fetch failure, an empty replacement token, or a transport
 * error on the retry all answer the retryable pending denial, so the client drops its held
 * bundle instead of serving secrets minted for a rejected identity. A source that never
 * answers, or confirms it dropped the second token as well, makes both refusals a pending
 * denial too: only a source that keeps the second token ends the denial. An `invalidate` that
 * does not settle before the deadline is a pending denial as well: the source may still finish
 * dropping the token, so its refusal is never cached as a terminal denial.
 */
export function createHttpSecrets(options: HttpSecretsOptions): Secrets {
  const url = `${options.stsUrl.replace(/\/+$/, '')}${STS_BUNDLE_HTTP_PATH}`;
  const fetchFn = options.fetch ?? fetch;
  const identity = options.getIdentityToken;

  return createSecrets(async request => {
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    const token = await identityBefore(identity, deadline);
    if (!token) throw new SecretTransportError('configuration', 'STS identity token is empty');

    const first = await postBundle(fetchFn, url, request, token, deadline);
    if (
      first.result.status !== 'denied' ||
      first.result.reason !== 'identity_rejected' ||
      identity.invalidate === undefined
    ) {
      return first;
    }

    /** One more try with `fresh`; a refusal there reaches `invalidate` too. */
    async function retryWith(fresh: string): Promise<BundleAnswer> {
      if (Date.now() >= deadline) {
        throw new SecretTransportError('timeout', RETRY_DEADLINE_MESSAGE);
      }
      const second = await postBundle(fetchFn, url, request, fresh, deadline);
      if (second.result.status === 'unavailable') {
        // A valid 503 on the retry is still downstream of an explicit identity_rejected:
        // returning it as an ordinary outage would keep serving the held bundle. Carry
        // STS's retry delay into the pending denial instead.
        throw new PendingIdentityDenialError(second.result.retryAfterSeconds);
      }
      if (second.result.status === 'denied' && second.result.reason === 'identity_rejected') {
        // A source that dropped the first token and still confirms dropping this one has nothing
        // left STS would accept, and one that never answers may still drop it: the refusal stays
        // provisional. Only a source that keeps this token ends the denial.
        if ((await invalidateBefore(identity, fresh, deadline)) !== false) {
          throw new PendingIdentityDenialError();
        }
      }
      return second;
    }

    const invalidation = await invalidateBefore(identity, token, deadline);
    if (invalidation === INVALIDATION_TIMED_OUT) {
      // Its own timer came first: the source may still drop the refused token. The client keeps
      // the bundle unservable for one backoff and then retries with a fresh identity, instead of
      // caching a denial that would outlive the identity it names.
      throw new PendingIdentityDenialError();
    }
    if (invalidation) {
      // The source dropped the refused token, or another request already replaced it: STS has
      // explicitly rejected this identity, so any failure from here — the deadline, a fresh
      // identity that never arrives or is empty, or the retry itself — keeps that denial as a
      // pending one. Answering an ordinary transport error would let the client keep serving
      // the bundle a rejected identity fetched.
      try {
        if (Date.now() >= deadline) {
          throw new SecretTransportError('timeout', RETRY_DEADLINE_MESSAGE);
        }
        const fresh = await identityBefore(identity, deadline);
        if (!fresh) throw new SecretTransportError('configuration', 'STS identity token is empty');
        return await retryWith(fresh);
      } catch (cause) {
        if (cause instanceof PendingIdentityDenialError) throw cause;
        throw new PendingIdentityDenialError();
      }
    }
    return first;
  });
}

/** The identity token, or a rejection once `deadline` passes first. */
async function identityBefore(identity: IdentityTokenSource, deadline: number): Promise<string> {
  const late = Promise.withResolvers<never>();
  const handle = setTimeout(
    () =>
      late.reject(
        new SecretTransportError(
          'timeout',
          'the STS identity token was not ready in time for a bundle read'
        )
      ),
    Math.max(0, deadline - Date.now())
  );
  try {
    return await Promise.race([Promise.resolve().then(() => identity()), late.promise]);
  } finally {
    clearTimeout(handle);
  }
}

/**
 * Whether the identity source dropped the refused token, before `deadline`. `false` is the
 * source's own refusal, which keeps the denial terminal; a source that throws does the same. When
 * the waiter's own timer comes first the answer is `INVALIDATION_TIMED_OUT`: the source may still
 * finish dropping the token, so the caller answers a retryable failure instead of a cached denial.
 */
async function invalidateBefore(
  identity: IdentityTokenSource,
  token: string,
  deadline: number
): Promise<boolean | typeof INVALIDATION_TIMED_OUT> {
  const invalidate = identity.invalidate;
  if (invalidate === undefined) return false;
  const late = Promise.withResolvers<typeof INVALIDATION_TIMED_OUT>();
  const handle = setTimeout(
    () => late.resolve(INVALIDATION_TIMED_OUT),
    Math.max(0, deadline - Date.now())
  );
  try {
    const dropped = Promise.resolve()
      .then(() => invalidate(token))
      .catch(() => false);
    return await Promise.race([dropped, late.promise]);
  } finally {
    clearTimeout(handle);
  }
}

async function postBundle(
  fetchFn: typeof fetch,
  url: string,
  request: BundleRequest,
  token: string,
  deadline: number
): Promise<BundleAnswer> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  if (request.ifNoneMatch !== undefined) headers['If-None-Match'] = request.ifNoneMatch;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
      // The request carries the identity token: a redirect is never followed, it fails the attempt.
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(0, deadline - Date.now())),
    });
  } catch (cause) {
    throw new SecretTransportError(
      isDeadlineAbort(cause) ? 'timeout' : 'upstream_unavailable',
      'the STS bundle request failed',
      { cause }
    );
  }
  return bundleResultFor(response);
}

/**
 * The request's own deadline ends the fetch rather than the upstream answering. Anything else a
 * fetch rejects with, such as a refused connection, is an upstream failure a retry may clear.
 */
function isDeadlineAbort(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null || !('name' in cause)) return false;
  return cause.name === 'TimeoutError' || cause.name === 'AbortError';
}

async function bundleResultFor(response: Response): Promise<BundleAnswer> {
  if (response.status === 304) {
    const etag = response.headers.get('ETag');
    if (etag === null) {
      throw new SecretTransportError('malformed_response', 'STS answered 304 without an ETag', {
        status: response.status,
      });
    }
    const stale = response.headers.get(STS_STALE_HEADER);
    if (stale === null) {
      throw new SecretTransportError(
        'malformed_response',
        `STS answered 304 without a ${STS_STALE_HEADER} header`,
        { status: response.status }
      );
    }
    const fetchedAt = response.headers.get(STS_FETCHED_AT_HEADER);
    if (fetchedAt === null) {
      throw new SecretTransportError(
        'malformed_response',
        `STS answered 304 without a ${STS_FETCHED_AT_HEADER} header`,
        { status: response.status }
      );
    }
    const synthesized = {
      status: 'not_modified' as const,
      etag,
      stale: staleHeader(stale),
      fetchedAt: fetchedAtHeader(fetchedAt),
    };
    // The headers are synthesized into a result here, so this transport validates that result
    // once; the client then consumes it without parsing it a second time.
    const parsed = BundleResultSchema.safeParse(synthesized);
    if (!parsed.success) {
      throw new SecretTransportError(
        'malformed_response',
        'STS answered 304 with fields that do not match the contract',
        { status: response.status, cause: parsed.error }
      );
    }
    return { result: parsed.data, httpStatus: response.status };
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new SecretTransportError(
      'malformed_response',
      `STS answered a redirect (${response.status})`,
      { status: response.status }
    );
  }

  // A contract answer explains itself; any other body is classified by the status it came with,
  // so a 503 with a broken body stays an upstream failure instead of a contract breach.
  let body: unknown;
  try {
    body = await response.json();
  } catch (cause) {
    throw bodyReadError(response, cause);
  }
  const parsed = BundleResultSchema.safeParse(body);
  if (!parsed.success) {
    throw classifiedResponse(response, 'STS answered a body that does not match the contract');
  }
  const result = parsed.data;
  const expected = bundleResultHttpStatus(result);
  if (expected !== response.status) {
    throw classifiedResponse(
      response,
      `STS answered ${response.status} for a ${result.status} result`
    );
  }
  return { result, httpStatus: response.status };
}

/**
 * A body that the request deadline aborts is a timeout; a body interrupted in transit is an
 * upstream failure a retry may clear; a body that arrived but is not JSON breaks the contract.
 * The request signal stays attached to the response, so the body read ends with the attempt.
 */
function bodyReadError(response: Response, cause: unknown): SecretTransportError {
  if (isDeadlineAbort(cause)) {
    return new SecretTransportError(
      'timeout',
      'the STS bundle answer did not arrive before the deadline',
      { status: response.status, cause }
    );
  }
  if (!(cause instanceof SyntaxError)) {
    return new SecretTransportError(
      'upstream_unavailable',
      'the STS bundle answer failed in transit',
      {
        status: response.status,
        retryAfterSeconds: retryAfterSeconds(response.headers.get('Retry-After')),
        cause,
      }
    );
  }
  return classifiedResponse(response, 'STS answered without a JSON body');
}

/** The status answers 5xx or 429 as an upstream failure; every other unusable answer breaks the contract. */
function classifiedResponse(response: Response, message: string): SecretTransportError {
  if (response.status >= 500 || response.status === 429) {
    return new SecretTransportError('upstream_unavailable', message, {
      status: response.status,
      retryAfterSeconds: retryAfterSeconds(response.headers.get('Retry-After')),
    });
  }
  return new SecretTransportError('malformed_response', message, { status: response.status });
}

/** `Retry-After` in seconds, when it is a positive integer; an HTTP date is left to the backoff. */
function retryAfterSeconds(header: string | null): number | undefined {
  if (header === null) return undefined;
  const seconds = Number(header);
  return Number.isInteger(seconds) && seconds > 0 ? seconds : undefined;
}

function staleHeader(value: string): boolean {
  switch (value) {
    case 'false':
      return false;
    case 'true':
      return true;
    default:
      throw new SecretTransportError(
        'malformed_response',
        `STS answered 304 with an invalid ${STS_STALE_HEADER} header`,
        { status: 304 }
      );
  }
}

function fetchedAtHeader(value: string): string {
  const parsed = FetchedAtSchema.safeParse(value);
  if (!parsed.success) {
    throw new SecretTransportError(
      'malformed_response',
      `STS answered 304 with an invalid ${STS_FETCHED_AT_HEADER} header`,
      { status: 304 }
    );
  }
  return parsed.data;
}
