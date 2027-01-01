import {
  MintResultSchema,
  STS_TOKEN_HTTP_PATH,
  StsTransportError,
  TOKEN_SIGNER_DEADLINE_MS,
  bodyReadError,
  classifyHttpFailure,
  clearableTimeout,
  createIdentityRejectionTracker,
  isDeadlineAbort,
  mintResultHttpStatus,
  postStsWithIdentityRetry,
  readBoundedJson,
  type IdentityTokenSource,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import {
  MINT_BATCH_WINDOW_MS,
  createServiceTokens,
  type MintAnswer,
  type MintHooks,
} from './client';
import type { HeldServiceTokens } from './types';
import { DEFAULT_SETTINGS } from './vercel/shared-token';

/** One mint request: STS's signer deadline plus transit. */
const REQUEST_TIMEOUT_MS = TOKEN_SIGNER_DEADLINE_MS + 5_000;
/**
 * The client's attempt timeout. The identity step can take up to the shared Vercel identity
 * deadline on a cold wave (design 4.4), then the mint request itself. Both tries of an attempt, the
 * retry with a fresh identity token after a refusal included, end within it: a caller that waits
 * this long always gets the attempt's own answer.
 */
export const HTTP_ATTEMPT_TIMEOUT_MS = DEFAULT_SETTINGS.deadlineMs + REQUEST_TIMEOUT_MS;
/** The tries end this long before the client's timeout, which starts at the read, not the call. */
const ATTEMPT_DEADLINE_MARGIN_MS = 500;
/**
 * Time an identity token must leave for its mint request: STS answers within its signer deadline.
 * An identity token that is not ready by then fails the attempt; its source may still finish and
 * keep it (the shared Vercel cache does), so the next attempt starts with it.
 */
const MINT_RESERVE_MS = TOKEN_SIGNER_DEADLINE_MS;
/** A mint answer carries at most `MAX_AUDIENCES_PER_MINT` tokens; cap its streamed body. */
export const MINT_RESPONSE_MAX_BYTES = 256 * 1024;

export type HttpServiceTokensOptions = {
  /** Base URL of the STS Worker, for example `https://sts.kilo-sts.dev`. */
  stsUrl: string;
  /**
   * Returns the caller's identity token for one attempt: a Vercel token exchanged for the STS
   * audience (`vercelIdentity` from `@kilocode/service-token-client/vercel`), a GitHub or Fly OIDC
   * token. Called inside the request that starts the attempt.
   */
  getIdentityToken: IdentityTokenSource;
  fetch?: typeof fetch;
  /**
   * The client's batch window (`ServiceTokensOptions.batchWindowMs`); `MINT_BATCH_WINDOW_MS` by
   * default.
   */
  batchWindowMs?: number;
  minRenewalLeadMs?: number;
  /**
   * Hears of every mint answer this client already parsed, so a caller that counts mints (the
   * Bouncer transport) need not read and parse the response body a second time. It fires once per
   * HTTP try, with the parsed result or the failure, and a throwing observer never fails the mint.
   */
  onMintResult?: (outcome: HttpMintOutcome) => void;
};

/** One mint try's answer: the parsed result with its HTTP status, or the error that ended it. */
export type HttpMintOutcome =
  | {
      request: MintRequest;
      result: MintResult;
      httpStatus: number;
      /** Whether the answer issued at least one token. */
      issued: boolean;
    }
  | { request: MintRequest; error: unknown; issued: false };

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
  const tracker = createIdentityRejectionTracker(identity);

  function acquireToken(identityDeadline: number, hooks?: MintHooks) {
    return tracker.acquireToken(identityDeadline, 'a mint', () => hooks?.getIdentityGeneration?.());
  }

  async function mintWithToken(
    request: MintRequest,
    token: string,
    deadline: number
  ): Promise<MintAnswer> {
    let reported = false;
    const report = (outcome: HttpMintOutcome): void => {
      if (reported) return;
      reported = true;
      try {
        options.onMintResult?.(outcome);
      } catch {
        // An observer counts answers; it must never turn a good mint into a failure.
      }
    };
    try {
      return await mintAttempt(request, token, deadline, report);
    } catch (error) {
      report({ request, error, issued: false });
      throw error;
    }
  }

  async function mintAttempt(
    request: MintRequest,
    token: string,
    deadline: number,
    report: (outcome: HttpMintOutcome) => void
  ): Promise<MintAnswer> {
    const timeout = clearableTimeout(Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now()));
    try {
      let response: Response;
      try {
        response = await fetchFn(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
          // The request carries the identity token: a redirect is never followed, it fails the attempt.
          redirect: 'manual',
          signal: timeout.signal,
        });
      } catch (cause) {
        throw new StsTransportError(
          isDeadlineAbort(cause) ? 'timeout' : 'upstream_unavailable',
          'the STS mint request failed',
          { cause }
        );
      }
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => undefined);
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
        body = await readBoundedJson(response, MINT_RESPONSE_MAX_BYTES, 'mint');
      } catch (cause) {
        if (cause instanceof StsTransportError) throw cause;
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
      report({
        request,
        result,
        httpStatus: response.status,
        issued: result.status === 'ok' && result.tokens.some(answer => answer.status === 'issued'),
      });
      return { result, httpStatus: response.status };
    } finally {
      timeout.clear();
    }
  }

  return createServiceTokens(
    async (request, hooks) => {
      const deadline = Date.now() + HTTP_ATTEMPT_TIMEOUT_MS - ATTEMPT_DEADLINE_MARGIN_MS;
      const acquired = await acquireToken(deadline - MINT_RESERVE_MS, hooks);
      let tryGeneration = acquired.generation;
      const firstToken = acquired.token;
      let currentToken = firstToken;
      // A valid 503 on the retry is still downstream of an explicit identity_rejected:
      // returning it as an ordinary outage would keep serving held tokens, so the shared
      // retry carries STS's retry delay into the pending denial instead. A second refusal
      // answers itself once its source confirms the drop (no `secondRefusalPendingOnDrop`).
      return postStsWithIdentityRetry({
        identity: tracker.trackedIdentityFor(deadline),
        deadline,
        firstToken,
        // Fires only on the contract-validated `identity_rejected` `classify` reads below:
        // every held token drops at once, before the retry under a fresh identity runs.
        onIdentityRejected: () => {
          const rejectedGen = tracker.effectiveGeneration(currentToken, tryGeneration);
          tracker.recordRejectedToken(currentToken, rejectedGen);
          hooks?.onIdentityRejected?.(rejectedGen);
        },
        attempt: async token => {
          currentToken = token;
          const answer = await mintWithToken(request, token, deadline);
          const generation = tracker.effectiveGeneration(token, tryGeneration);
          return generation === undefined ? answer : { ...answer, identityGeneration: generation };
        },
        classify: answer =>
          answer.result.status === 'identity_rejected'
            ? { kind: 'identity_rejected' }
            : answer.result.status === 'unavailable'
              ? { kind: 'unavailable', retryAfterSeconds: answer.result.retryAfterSeconds }
              : { kind: 'other' },
        freshToken: async () => {
          const next = await acquireToken(deadline - MINT_RESERVE_MS, hooks);
          tryGeneration = next.generation;
          currentToken = next.token;
          return next.token;
        },
      });
    },
    {
      attemptTimeoutMs: HTTP_ATTEMPT_TIMEOUT_MS,
      batchWindowMs: options.batchWindowMs ?? MINT_BATCH_WINDOW_MS,
      minRenewalLeadMs: options.minRenewalLeadMs ?? 0,
      // Node and Vercel keep a promise alive across requests, so a waiting read wakes on the answer.
      notifyWaiters: true,
    }
  );
}
