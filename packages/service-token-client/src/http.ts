import {
  MintResultSchema,
  STS_TOKEN_HTTP_PATH,
  mintResultHttpStatus,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { createServiceTokens, PendingIdentityDenialError, type MintAnswer } from './client';
import { ServiceTokenTransportError } from './errors';
import type { ServiceTokens } from './types';

/** One mint request: STS's 5 s signer deadline plus transit. */
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * The client's attempt timeout. The identity step can take up to 20 s on a cold Vercel wave (the
 * shared exchange, design 4.4), then the mint request itself. Both tries of an attempt, the retry
 * with a fresh identity token after a refusal included, end within it: a caller that waits this
 * long always gets the attempt's own answer.
 */
export const HTTP_ATTEMPT_TIMEOUT_MS = 30_000;
/** The tries end this long before the client's timeout, which starts at the read, not the call. */
const ATTEMPT_DEADLINE_MARGIN_MS = 500;
/**
 * Time an identity token must leave for its mint request: STS answers within its 5 s signer
 * deadline. An identity token that is not ready by then fails the attempt; its source may still
 * finish and keep it (the shared Vercel cache does), so the next attempt starts with it.
 */
const MINT_RESERVE_MS = 5_000;

/**
 * Returns the caller's identity token for one attempt. `invalidate`, when the source caches
 * tokens it did not obtain itself (the shared Vercel cache), hears of every token STS refused:
 * it drops one it took from that cache, or notes that another request already replaced it, and
 * says whether the next call may return a different one.
 */
export type IdentityTokenSource = {
  (): string | Promise<string>;
  invalidate?: (token: string) => Promise<boolean>;
};

export type HttpServiceTokensOptions = {
  /** Base URL of the STS Worker, for example `https://sts.kiloapps.io`. */
  stsUrl: string;
  /**
   * Returns the caller's identity token for one attempt: a Vercel token exchanged for the STS
   * audience (`vercelIdentity` from `@kilocode/service-token-client/vercel`), a GitHub or Fly OIDC
   * token. Called inside the request that starts the attempt.
   */
  getIdentityToken: IdentityTokenSource;
  fetch?: typeof fetch;
};

/** The identity token, or a rejection once `deadline` passes first. */
async function identityBefore(identity: IdentityTokenSource, deadline: number): Promise<string> {
  const late = Promise.withResolvers<never>();
  const handle = setTimeout(
    () =>
      late.reject(
        new ServiceTokenTransportError(
          'timeout',
          'the STS identity token was not ready in time for a mint'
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
 * Lets the identity source drop a refused token, but never past the attempt's deadline: STS has
 * already refused, so a source that hangs must not delay the refusal or a second mint. The
 * abandoned promise keeps its rejection sink, so it cannot surface as unhandled.
 */
async function invalidatedBefore(
  identity: IdentityTokenSource,
  token: string,
  deadline: number
): Promise<boolean> {
  const invalidate = identity.invalidate;
  if (invalidate === undefined) return false;
  const pending = Promise.resolve()
    .then(() => invalidate.call(identity, token))
    .catch(() => false);
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    void pending;
    return false;
  }
  const bound = Promise.withResolvers<boolean>();
  const handle = setTimeout(() => bound.resolve(false), remaining);
  try {
    return await Promise.race([pending, bound.promise]);
  } finally {
    clearTimeout(handle);
  }
}

/**
 * The request's own deadline ends the fetch rather than the upstream answering. Anything else a
 * fetch rejects with, such as a refused connection, is an upstream failure a retry may clear.
 */
function isDeadlineAbort(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null || !('name' in cause)) return false;
  return cause.name === 'TimeoutError' || cause.name === 'AbortError';
}

/** A 5xx or 429 answer is an upstream failure; every other unusable answer breaks the contract. */
function mintResponseError(response: Response, message: string): ServiceTokenTransportError {
  if (response.status >= 500 || response.status === 429) {
    return new ServiceTokenTransportError('upstream_unavailable', message, {
      status: response.status,
      retryAfterSeconds: retryAfterSeconds(response.headers.get('Retry-After')),
    });
  }
  return new ServiceTokenTransportError('malformed_response', message, { status: response.status });
}

/**
 * A body that the request deadline aborts is a timeout; a body interrupted in transit is an
 * upstream failure a retry may clear; a body that arrived but is not JSON breaks the contract.
 * The request signal stays attached to the response, so the body read ends with the attempt.
 */
function mintBodyError(response: Response, cause: unknown): ServiceTokenTransportError {
  if (isDeadlineAbort(cause)) {
    return new ServiceTokenTransportError(
      'timeout',
      'the STS mint answer did not arrive before the deadline',
      { status: response.status, cause }
    );
  }
  if (!(cause instanceof SyntaxError)) {
    return new ServiceTokenTransportError(
      'upstream_unavailable',
      'the STS mint answer failed in transit',
      {
        status: response.status,
        retryAfterSeconds: retryAfterSeconds(response.headers.get('Retry-After')),
        cause,
      }
    );
  }
  return mintResponseError(response, 'STS answered a mint without a JSON body');
}

/** `Retry-After` in seconds, when it is a positive integer; an HTTP date is left to the backoff. */
function retryAfterSeconds(header: string | null): number | undefined {
  if (header === null) return undefined;
  const seconds = Number(header);
  return Number.isInteger(seconds) && seconds > 0 ? seconds : undefined;
}

/**
 * Mints over `POST /v1/token`. An identity provider that fails or returns an empty token is a
 * retryable failure, so the client keeps serving the tokens it holds. When STS answers
 * `identity_rejected`, the identity source hears of it through `invalidate`; when it drops a
 * token it took from a shared cache, the same attempt asks once more with a fresh one. A second
 * refusal is the attempt's answer and reaches `invalidate` too, so the source can stop asking for
 * fresh tokens (the Vercel source's refusal marker): one refusal costs at most one more identity
 * token and one more mint per attempt, and the client asks again only after `DENIED_RECHECK_MS`.
 * A retry that instead fails — deadline, identity fetch, or transport — raises
 * `PendingIdentityDenialError`, so the explicit refusal drops the held tokens rather than
 * degrading into an outage that keeps serving them. Both tries share one deadline just under
 * `HTTP_ATTEMPT_TIMEOUT_MS`: each identity token must arrive `MINT_RESERVE_MS` before it, and
 * each mint request ends by it.
 */
export function createHttpServiceTokens(options: HttpServiceTokensOptions): ServiceTokens {
  const url = `${options.stsUrl.replace(/\/+$/, '')}${STS_TOKEN_HTTP_PATH}`;
  const fetchFn = options.fetch ?? fetch;
  const identity = options.getIdentityToken;

  async function mintWith(
    request: MintRequest,
    deadline: number
  ): Promise<{ token: string; result: MintResult; httpStatus: number }> {
    const token = await identityBefore(identity, deadline - MINT_RESERVE_MS);
    if (!token)
      throw new ServiceTokenTransportError('configuration', 'STS identity token is empty');
    let response: Response;
    try {
      response = await fetchFn(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        // The request carries the identity token: a redirect is never followed, it fails the attempt.
        redirect: 'manual',
        signal: AbortSignal.timeout(
          Math.max(0, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now()))
        ),
      });
    } catch (cause) {
      throw new ServiceTokenTransportError(
        isDeadlineAbort(cause) ? 'timeout' : 'upstream_unavailable',
        'the STS mint request failed',
        { cause }
      );
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new ServiceTokenTransportError(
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
      throw mintBodyError(response, cause);
    }
    const parsed = MintResultSchema.safeParse(body);
    if (!parsed.success) {
      throw mintResponseError(
        response,
        'STS answered a mint body that does not match the contract'
      );
    }
    const result = parsed.data;
    // STS answers 413 with the invalid_request body for a body past its budget.
    const expected = mintResultHttpStatus(result);
    if (response.status !== expected && !(response.status === 413 && expected === 400)) {
      throw mintResponseError(
        response,
        `STS answered ${response.status} for a ${result.status} result`
      );
    }
    return { token, result, httpStatus: response.status };
  }

  return createServiceTokens(
    async request => {
      const deadline = Date.now() + HTTP_ATTEMPT_TIMEOUT_MS - ATTEMPT_DEADLINE_MARGIN_MS;
      const first = await mintWith(request, deadline);
      const firstAnswer: MintAnswer = { result: first.result, httpStatus: first.httpStatus };
      if (first.result.status !== 'identity_rejected') return firstAnswer;
      if (!(await invalidatedBefore(identity, first.token, deadline))) return firstAnswer;
      // The source confirmed the refused token is gone: from here the explicit denial
      // outlives any failure of the retry, as a pending denial the client drops held
      // tokens for instead of serving tokens a rejected identity minted.
      try {
        const second = await mintWith(request, deadline);
        if (second.result.status === 'unavailable') {
          // A valid 503 on the retry is still downstream of an explicit identity_rejected:
          // returning it as an ordinary outage would keep serving held tokens.
          throw new PendingIdentityDenialError(second.result.retryAfterSeconds);
        }
        if (second.result.status === 'identity_rejected') {
          await invalidatedBefore(identity, second.token, deadline);
        }
        return { result: second.result, httpStatus: second.httpStatus };
      } catch (cause) {
        if (cause instanceof PendingIdentityDenialError) throw cause;
        throw new PendingIdentityDenialError();
      }
    },
    { attemptTimeoutMs: HTTP_ATTEMPT_TIMEOUT_MS }
  );
}
