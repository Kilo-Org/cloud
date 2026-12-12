import {
  BundleResultSchema,
  PendingIdentityDenialError,
  STS_BUNDLE_HTTP_PATH,
  STS_FETCHED_AT_HEADER,
  STS_STALE_HEADER,
  StsTransportError,
  bodyReadError,
  bundleResultHttpStatus,
  classifyHttpFailure,
  identityWithin,
  invalidateWithin,
  isDeadlineAbort,
  type BundleRequest,
  type IdentityTokenSource,
} from '@kilocode/sts-contracts';
import { FIRST_LOAD_DEADLINE_MS, createSecrets, type BundleAnswer } from './client';
import type { Secrets } from './types';

/**
 * One HTTP request may outlive the attempt that sent it: a fill of an empty bundle object can
 * take most of the first-load window, and its answer still lands after the client has started
 * a newer attempt. Both tries of one attempt share this deadline.
 */
const REQUEST_TIMEOUT_MS = FIRST_LOAD_DEADLINE_MS;
/** A retry the source confirmed is not a denial: the attempt ran out of time instead. */
const RETRY_DEADLINE_MESSAGE = 'STS bundle retry exceeded request deadline';
const IDENTITY_PURPOSE = 'a bundle read';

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
    const token = await identityWithin(identity, deadline, IDENTITY_PURPOSE);
    if (!token) throw new StsTransportError('configuration', 'STS identity token is empty');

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
        throw new StsTransportError('timeout', RETRY_DEADLINE_MESSAGE);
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
        if ((await invalidateWithin(identity, fresh, deadline)) !== 'refused') {
          throw new PendingIdentityDenialError();
        }
      }
      return second;
    }

    const invalidation = await invalidateWithin(identity, token, deadline);
    if (invalidation === 'timed_out') {
      // Its own timer came first: the source may still drop the refused token. The client keeps
      // the bundle unservable for one backoff and then retries with a fresh identity, instead of
      // caching a denial that would outlive the identity it names.
      throw new PendingIdentityDenialError();
    }
    if (invalidation === 'dropped') {
      // The source dropped the refused token, or another request already replaced it: STS has
      // explicitly rejected this identity, so any failure from here — the deadline, a fresh
      // identity that never arrives or is empty, or the retry itself — keeps that denial as a
      // pending one. Answering an ordinary transport error would let the client keep serving
      // the bundle a rejected identity fetched.
      try {
        if (Date.now() >= deadline) {
          throw new StsTransportError('timeout', RETRY_DEADLINE_MESSAGE);
        }
        const fresh = await identityWithin(identity, deadline, IDENTITY_PURPOSE);
        if (!fresh) throw new StsTransportError('configuration', 'STS identity token is empty');
        return await retryWith(fresh);
      } catch (cause) {
        if (cause instanceof PendingIdentityDenialError) throw cause;
        throw new PendingIdentityDenialError(
          cause instanceof StsTransportError ? cause.retryAfterSeconds : undefined
        );
      }
    }
    return first;
  });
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
    throw new StsTransportError(
      isDeadlineAbort(cause) ? 'timeout' : 'upstream_unavailable',
      'the STS bundle request failed',
      { cause }
    );
  }
  return bundleResultFor(response);
}

async function bundleResultFor(response: Response): Promise<BundleAnswer> {
  if (response.status === 304) {
    // A 304 has no body: its headers are synthesized into a result here, so this transport
    // validates that result once (a missing or invalid header fails it), and the client then
    // consumes it without parsing it a second time.
    const stale = response.headers.get(STS_STALE_HEADER);
    const parsed = BundleResultSchema.safeParse({
      status: 'not_modified',
      etag: response.headers.get('ETag'),
      stale: stale === 'true' ? true : stale === 'false' ? false : stale,
      fetchedAt: response.headers.get(STS_FETCHED_AT_HEADER),
    });
    if (!parsed.success) {
      const headers = `ETag, ${STS_STALE_HEADER} or ${STS_FETCHED_AT_HEADER}`;
      throw new StsTransportError(
        'malformed_response',
        `STS answered 304 without a valid ${headers} header`,
        { status: response.status, cause: parsed.error }
      );
    }
    return { result: parsed.data, httpStatus: response.status };
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new StsTransportError(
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
    throw bodyReadError(response, cause, 'bundle');
  }
  const parsed = BundleResultSchema.safeParse(body);
  if (!parsed.success) {
    throw classifyHttpFailure(response, 'STS answered a body that does not match the contract');
  }
  const result = parsed.data;
  const expected = bundleResultHttpStatus(result);
  if (expected !== response.status) {
    throw classifyHttpFailure(
      response,
      `STS answered ${response.status} for a ${result.status} result`
    );
  }
  return { result, httpStatus: response.status };
}
