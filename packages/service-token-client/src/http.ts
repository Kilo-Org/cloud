import {
  MintResultSchema,
  STS_TOKEN_HTTP_PATH,
  StsTransportError,
  TOKEN_SIGNER_DEADLINE_MS,
  bodyReadError,
  classifyHttpFailure,
  identityWithin,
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
import { DEFAULT_SETTINGS as SHARED_TOKEN_DEFAULT_SETTINGS } from './vercel/shared-token';

/** One mint request: STS's signer deadline plus transit. */
const REQUEST_TIMEOUT_MS = TOKEN_SIGNER_DEADLINE_MS + 5_000;
/**
 * The client's attempt timeout. The identity step can take up to 20 s on a cold Vercel wave (the
 * shared exchange, design 4.4), then the mint request itself. Both tries of an attempt, the retry
 * with a fresh identity token after a refusal included, end within it: a caller that waits this
 * long always gets the attempt's own answer.
 */
export const HTTP_ATTEMPT_TIMEOUT_MS =
  SHARED_TOKEN_DEFAULT_SETTINGS.deadlineMs + REQUEST_TIMEOUT_MS;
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
const MAX_REJECTED_TOKENS = 16;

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
 * A deadline signal the caller can clear: the timer is released in `clear()` once the fetch
 * and its body settle, instead of living to the deadline as `AbortSignal.timeout` would, and an
 * outer signal aborts it (its listener is removed by `clear()`).
 */
export function clearableTimeout(
  ms: number,
  forward?: AbortSignal
): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, ms));
  const onAbort = () => controller.abort(forward?.reason);
  if (forward?.aborted === true) controller.abort(forward.reason);
  else forward?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      forward?.removeEventListener('abort', onAbort);
    },
  };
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
  /**
   * Rejected identity tokens mapped to the generation at which STS refused them. While an async
   * `invalidate()` is in flight (or after it confirmed a drop), any concurrent try that receives
   * the same rejected token clamps its generation to the rejected generation so it cannot publish
   * held tokens. Removed if the source explicitly refuses to drop the token.
   */
  const rejectedTokens = new Map<string, { generation: number; confirmedDrop: boolean }>();
  /**
   * Active `invalidate(token)` promises per token so concurrent calls wait for all active
   * evictions instead of reusing a rejected token. Each entry expires at its call's deadline so a
   * hanging `invalidate()` cannot leak or stall later attempts forever.
   */
  const inFlightInvalidations = new Map<string, Set<Promise<void>>>();
  const sourceInvalidate = identity.invalidate;

  function removeInFlight(token: string, entry: Promise<void>): void {
    const active = inFlightInvalidations.get(token);
    if (active === undefined) return;
    active.delete(entry);
    if (active.size === 0) inFlightInvalidations.delete(token);
  }

  function trackedIdentityFor(deadline: number): IdentityTokenSource {
    if (sourceInvalidate === undefined) return identity;
    return Object.assign(() => identity(), {
      invalidate: async (token: string) => {
        const myRecord = rejectedTokens.get(token);
        const pending = Promise.withResolvers<void>();
        let active = inFlightInvalidations.get(token);
        if (active === undefined) {
          active = new Set();
          inFlightInvalidations.set(token, active);
        }
        active.add(pending.promise);
        const clearUnconfirmed = () => {
          const current = rejectedTokens.get(token);
          if (
            myRecord !== undefined &&
            current === myRecord &&
            !myRecord.confirmedDrop &&
            !inFlightInvalidations.has(token)
          ) {
            rejectedTokens.delete(token);
          }
        };
        // Evict this tracking entry if `sourceInvalidate` hangs past the attempt deadline.
        const release = () => {
          removeInFlight(token, pending.promise);
          clearUnconfirmed();
          pending.resolve();
        };
        const expiry = clearableTimeout(deadline - Date.now());
        expiry.signal.addEventListener('abort', release, { once: true });
        try {
          const dropped = await sourceInvalidate.call(identity, token);
          const current = rejectedTokens.get(token);
          if (dropped) {
            if (current !== undefined) {
              current.confirmedDrop = true;
            } else if (myRecord !== undefined) {
              storeRejectedToken(token, myRecord.generation, true);
            }
          } else {
            removeInFlight(token, pending.promise);
            clearUnconfirmed();
          }
          return dropped;
        } catch (cause) {
          removeInFlight(token, pending.promise);
          clearUnconfirmed();
          throw cause;
        } finally {
          expiry.signal.removeEventListener('abort', release);
          expiry.clear();
          release();
        }
      },
    });
  }

  async function waitForInvalidation(token: string, identityDeadline: number): Promise<void> {
    for (;;) {
      const active = inFlightInvalidations.get(token);
      if (active === undefined || active.size === 0) return;
      const remaining = identityDeadline - Date.now();
      if (remaining <= 0) {
        throw new StsTransportError('timeout', 'STS identity invalidation timed out');
      }
      const snapshot = [...active];
      const timeout = clearableTimeout(remaining);
      const aborted = Promise.withResolvers<never>();
      const onAbort = () =>
        aborted.reject(new StsTransportError('timeout', 'STS identity invalidation timed out'));
      timeout.signal.addEventListener('abort', onAbort, { once: true });
      try {
        await Promise.race([Promise.all(snapshot), aborted.promise]);
      } finally {
        timeout.signal.removeEventListener('abort', onAbort);
        timeout.clear();
      }
    }
  }

  async function acquireToken(
    identityDeadline: number,
    hooks?: MintHooks
  ): Promise<{ token: string; generation: number | undefined }> {
    let generation = hooks?.getIdentityGeneration?.();
    let token = await identityWithin(identity, identityDeadline, 'a mint');
    if (!token) throw new StsTransportError('configuration', 'STS identity token is empty');
    if (inFlightInvalidations.has(token)) {
      await waitForInvalidation(token, identityDeadline);
      generation = hooks?.getIdentityGeneration?.();
      token = await identityWithin(identity, identityDeadline, 'a mint');
      if (!token) throw new StsTransportError('configuration', 'STS identity token is empty');
    }
    if (rejectedTokens.has(token)) {
      throw new StsTransportError(
        'upstream_unavailable',
        'STS identity source returned a previously rejected token'
      );
    }
    return { token, generation };
  }

  function storeRejectedToken(token: string, generation: number, confirmedDrop: boolean): void {
    const existing = rejectedTokens.get(token);
    if (existing !== undefined) {
      if (generation < existing.generation) existing.generation = generation;
      if (confirmedDrop) existing.confirmedDrop = true;
      return;
    }
    if (rejectedTokens.size >= MAX_REJECTED_TOKENS) {
      const oldest = rejectedTokens.keys().next().value;
      if (oldest !== undefined) rejectedTokens.delete(oldest);
    }
    rejectedTokens.set(token, { generation, confirmedDrop });
  }

  function recordRejectedToken(token: string, generation: number | undefined): void {
    if (sourceInvalidate === undefined || generation === undefined) return;
    storeRejectedToken(token, generation, false);
  }

  function effectiveGeneration(token: string, captured: number | undefined): number | undefined {
    if (captured === undefined) return undefined;
    const rejected = rejectedTokens.get(token);
    return rejected === undefined ? captured : Math.min(captured, rejected.generation);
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
        identity: trackedIdentityFor(deadline),
        deadline,
        firstToken,
        // Fires only on the contract-validated `identity_rejected` `classify` reads below:
        // every held token drops at once, before the retry under a fresh identity runs.
        onIdentityRejected: () => {
          const rejectedGen = effectiveGeneration(currentToken, tryGeneration);
          recordRejectedToken(currentToken, rejectedGen);
          hooks?.onIdentityRejected?.(rejectedGen);
        },
        attempt: async token => {
          currentToken = token;
          const answer = await mintWithToken(request, token, deadline);
          const generation = effectiveGeneration(token, tryGeneration);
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
