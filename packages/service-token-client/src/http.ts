import {
  MintResultSchema,
  PendingIdentityDenialError,
  STS_TOKEN_HTTP_PATH,
  StsTransportError,
  bodyReadError,
  classifyHttpFailure,
  identityWithin,
  invalidateWithin,
  isDeadlineAbort,
  mintResultHttpStatus,
  type IdentityTokenSource,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { createServiceTokens, type MintAnswer } from './client';
import type { HeldServiceTokens } from './types';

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
 * degrading into an outage that keeps serving them. An `invalidate` that does not settle before
 * the deadline is a pending denial as well: the source may still finish dropping the token, so
 * its refusal is never cached as a denial. Both tries share one deadline just under
 * `HTTP_ATTEMPT_TIMEOUT_MS`: each identity token must arrive `MINT_RESERVE_MS` before it, and
 * each mint request ends by it.
 */
export function createHttpServiceTokens(options: HttpServiceTokensOptions): HeldServiceTokens {
  const url = `${options.stsUrl.replace(/\/+$/, '')}${STS_TOKEN_HTTP_PATH}`;
  const fetchFn = options.fetch ?? fetch;
  const identity = options.getIdentityToken;

  async function mintWith(
    request: MintRequest,
    deadline: number
  ): Promise<{ token: string; result: MintResult; httpStatus: number }> {
    const token = await identityWithin(identity, deadline - MINT_RESERVE_MS, 'a mint');
    if (!token) throw new StsTransportError('configuration', 'STS identity token is empty');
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
      throw new StsTransportError(
        isDeadlineAbort(cause) ? 'timeout' : 'upstream_unavailable',
        'the STS mint request failed',
        { cause }
      );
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
      throw bodyReadError(response, cause, 'mint');
    }
    const parsed = MintResultSchema.safeParse(body);
    if (!parsed.success) {
      throw classifyHttpFailure(
        response,
        'STS answered a mint body that does not match the contract'
      );
    }
    const result = parsed.data;
    // STS answers 413 with the invalid_request body for a body past its budget.
    const expected = mintResultHttpStatus(result);
    if (response.status !== expected && !(response.status === 413 && expected === 400)) {
      throw classifyHttpFailure(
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
      const invalidation = await invalidateWithin(identity, first.token, deadline);
      if (invalidation === 'refused') return firstAnswer;
      // The source may still drop the refused token: the refusal stays pending, never cached.
      if (invalidation === 'timed_out') throw new PendingIdentityDenialError();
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
        if (
          second.result.status === 'identity_rejected' &&
          (await invalidateWithin(identity, second.token, deadline)) === 'timed_out'
        ) {
          throw new PendingIdentityDenialError();
        }
        return { result: second.result, httpStatus: second.httpStatus };
      } catch (cause) {
        if (cause instanceof PendingIdentityDenialError) throw cause;
        throw new PendingIdentityDenialError(
          cause instanceof StsTransportError ? cause.retryAfterSeconds : undefined
        );
      }
    },
    { attemptTimeoutMs: HTTP_ATTEMPT_TIMEOUT_MS }
  );
}
