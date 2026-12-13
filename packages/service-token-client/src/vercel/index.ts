import { getVercelOidcToken } from '@vercel/oidc';
import type { IdentityTokenSource } from '@kilocode/sts-contracts';
import {
  SharedExchangedToken,
  deploymentIdentityOf,
  type Exchange,
  type SharedCache,
  type SharedTokenSettings,
} from './shared-token';

export {
  DEFAULT_SETTINGS,
  SharedExchangedToken,
  cacheTtlSeconds,
  deploymentIdentityOf,
  expOf,
} from './shared-token';
export type {
  Clock,
  Exchange,
  ExchangeAttempt,
  SharedCache,
  SharedTokenReport,
  SharedTokenResult,
  SharedTokenSettings,
  TokenSource,
} from './shared-token';

/**
 * Vercel's custom-audience exchange, the endpoint `exchangeVercelOidcToken` in `@vercel/oidc`
 * calls (https://vercel.com/docs/oidc/reference). The client calls it itself: the shared-cache
 * algorithm must tell a 429 from other failures, and `@vercel/oidc` reports every failure as one
 * plain `Error`.
 */
export const VERCEL_EXCHANGE_URL = 'https://oidc.vercel.com/~token';
const EXCHANGE_TIMEOUT_MS = 10_000;

/**
 * A deadline signal the caller can clear: the timer is released once the exchange settles
 * instead of living to the deadline, and the shared-token deadline signal is forwarded (its
 * listener is removed on clear).
 */
function clearableTimeout(
  ms: number,
  forward: AbortSignal
): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, ms));
  const onAbort = () => controller.abort(forward.reason);
  if (forward.aborted) controller.abort(forward.reason);
  else forward.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      forward.removeEventListener('abort', onAbort);
    },
  };
}

/** The identity source `vercelIdentity` returns, with its read-only exchanged-token probe. */
export type VercelIdentitySource = IdentityTokenSource & {
  /** Whether an exchanged token is already held (memory or shared cache); never exchanges. */
  isExchangedTokenHeld(): Promise<boolean>;
};

export type VercelIdentityOptions = {
  /** The STS issuer of the environment the function calls, for example `https://sts.kiloapps.io`. */
  stsAudience: string;
  /**
   * The Vercel Runtime Cache, for example
   * `getCache({ namespace: 'sts-exchange', keyHashFunction: key => key })` from `@vercel/functions`.
   * The keys are SHA-256 already; the package's default 32-bit key hash could let two keys share an
   * entry.
   */
  cache: SharedCache;
  /** The function's own OIDC token; defaults to `getVercelOidcToken()` from `@vercel/oidc`. */
  getBaseToken?: () => Promise<string>;
  /** Defaults to one POST to `VERCEL_EXCHANGE_URL`. */
  exchange?: Exchange;
  settings?: Partial<SharedTokenSettings>;
};

/**
 * One exchange: `{ token, aud }` to Vercel, which answers a token with the base token's `exp`, the
 * given `aud` and an `act` claim. Only the status reaches the caller on a failure: an error body
 * could echo the token. The body carries the base token, so a redirect is never followed: a 307 or
 * 308 would resend it to the target, another origin included. A 3xx fails the exchange. It gives
 * up after `EXCHANGE_TIMEOUT_MS`, or earlier when `signal` aborts (the shared-token deadline).
 */
export function vercelExchange(fetchFn: typeof fetch = fetch): Exchange {
  return async (baseToken, audience, signal) => {
    let response: Response;
    const timeout = clearableTimeout(EXCHANGE_TIMEOUT_MS, signal);
    try {
      response = await fetchFn(VERCEL_EXCHANGE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ token: baseToken, aud: audience }),
        redirect: 'manual',
        signal: timeout.signal,
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      return { kind: 'failed', detail: `the exchange request failed (${name})` };
    } finally {
      timeout.clear();
    }
    if (response.status === 429) {
      await response.body?.cancel();
      return { kind: 'rate_limited' };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return { kind: 'failed', detail: `the exchange answered ${response.status}` };
    }
    const body: unknown = await response.json().catch(() => null);
    if (typeof body === 'object' && body !== null && 'token' in body) {
      if (typeof body.token === 'string' && body.token !== '') {
        return { kind: 'token', token: body.token };
      }
    }
    return { kind: 'failed', detail: 'the exchange answered no token' };
  };
}

/**
 * The identity a Vercel function presents to STS (`getIdentityToken` of `createHttpServiceTokens`).
 * Create it once per instance, at module scope; each call reads the function's own OIDC token from
 * the request, never at module scope, and returns a token whose only audience is `stsAudience`,
 * shared across the deployment's instances through the Runtime Cache (decision Q49): used until
 * 60 seconds before its own `exp`; on a miss a random wait and a re-read, then a claim marker so one
 * request exchanges; no second exchange after a 429 while the marker lives; a request with no token
 * after 20 seconds, or with a base token that has under 60 seconds left on a miss, fails. A custom
 * environment, which may share the preview Runtime Cache partition, keeps its token in instance
 * memory only and exchanges once per instance per base-token renewal (`shared-token.ts` step 2b).
 * `invalidate` drops a token STS refused when it came from the shared cache, and writes a 60 s
 * refusal marker for the deployment when STS refused the instance's own exchanged token, so no
 * instance re-exchanges while STS refuses the deployment (see `SharedExchangedToken.invalidate`);
 * `createHttpServiceTokens` calls it.
 */
export function vercelIdentity(options: VercelIdentityOptions): VercelIdentitySource {
  const shared = new SharedExchangedToken(options.cache, { settings: options.settings });
  const exchange = options.exchange ?? vercelExchange();
  const getBaseToken = options.getBaseToken ?? (() => getVercelOidcToken());
  /**
   * The one cold acquisition in flight per deployment identity and audience on this source.
   * Concurrent cold callers (a multi-scope priming, a cold wave within one instance) share one
   * Runtime Cache read wave and exchange instead of racing identical ones; the entry clears when
   * the acquisition settles and when `invalidate` refuses its identity. The shared token source
   * coalesces again underneath, so a direct `SharedExchangedToken` caller shares too.
   */
  const pending = new Map<string, Promise<string>>();
  const fetchToken = async (baseToken: string): Promise<string> => {
    const result = await shared.get(baseToken, options.stsAudience, exchange);
    if (result.status === 'failed') {
      throw new Error(`no Vercel token for the STS audience: ${result.detail}`);
    }
    return result.token;
  };
  const get = async (): Promise<string> => {
    const baseToken = await getBaseToken();
    const deployment = deploymentIdentityOf(baseToken);
    if (deployment === null) return await fetchToken(baseToken);
    const key = `${deployment}\n${options.stsAudience}`;
    const running = pending.get(key);
    if (running !== undefined) return await running;
    const acquisition = fetchToken(baseToken).finally(() => {
      if (pending.get(key) === acquisition) pending.delete(key);
    });
    pending.set(key, acquisition);
    return await acquisition;
  };
  const isExchangedTokenHeld = async (): Promise<boolean> => {
    try {
      return await shared.peek(await getBaseToken(), options.stsAudience);
    } catch {
      return false;
    }
  };
  return Object.assign(get, {
    invalidate: async (token: string): Promise<boolean> => {
      const deployment = deploymentIdentityOf(token);
      if (deployment !== null) pending.delete(`${deployment}\n${options.stsAudience}`);
      return await shared.invalidate(token);
    },
    isExchangedTokenHeld,
  });
}
