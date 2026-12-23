import { readFile } from 'node:fs/promises';
import { readBoundedJson, type IdentityTokenSource } from '@kilocode/sts-contracts';
import { clearableTimeout } from '../http';
import {
  SharedExchangedToken,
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
/** An exchange answer is a small JSON envelope carrying one token. */
export const VERCEL_EXCHANGE_MAX_BYTES = 32 * 1024;

/** The identity source `vercelIdentity` returns, with its read-only exchanged-token probe. */
export type VercelIdentitySource = IdentityTokenSource & {
  /** Whether an exchanged token is already held (memory or shared cache); never exchanges. */
  isExchangedTokenHeld(): Promise<boolean>;
};

/**
 * Reads the Vercel runtime's own OIDC base token from `VERCEL_OIDC_TOKEN_FILE` (when set) or
 * `process.env.VERCEL_OIDC_TOKEN`. Never consults `@vercel/request-context` or inbound
 * `x-vercel-oidc-token` headers so untrusted request headers cannot override the runtime token or
 * select another deployment's Runtime Cache entry.
 */
export async function getVercelRuntimeOidcToken(
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<string> {
  const tokenFile = env.VERCEL_OIDC_TOKEN_FILE?.trim();
  if (tokenFile) {
    const token = (await readFile(tokenFile, 'utf8')).trim();
    if (!token) {
      throw new Error('The Vercel OIDC token file is empty');
    }
    return token;
  }
  const token = env.VERCEL_OIDC_TOKEN?.trim();
  if (!token) {
    throw new Error(
      'Vercel OIDC base token is unavailable: neither VERCEL_OIDC_TOKEN_FILE nor VERCEL_OIDC_TOKEN is set'
    );
  }
  return token;
}

export type VercelIdentityOptions = {
  /** The STS issuer of the environment the function calls, for example `https://sts.kilo-sts.dev`. */
  stsAudience: string;
  /**
   * The Vercel Runtime Cache, for example
   * `getCache({ namespace: 'sts-exchange', keyHashFunction: key => key })` from `@vercel/functions`.
   * The keys are SHA-256 already; the package's default 32-bit key hash could let two keys share an
   * entry.
   */
  cache: SharedCache;
  /**
   * The function's own OIDC token; defaults to `getVercelRuntimeOidcToken()`, which reads only
   * `VERCEL_OIDC_TOKEN_FILE` or `process.env.VERCEL_OIDC_TOKEN` and ignores inbound request headers.
   */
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
    const timeout = clearableTimeout(EXCHANGE_TIMEOUT_MS, signal);
    try {
      let response: Response;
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
      }
      if (response.status === 429) {
        await response.body?.cancel();
        return { kind: 'rate_limited' };
      }
      if (!response.ok) {
        await response.body?.cancel();
        return { kind: 'failed', detail: `the exchange answered ${response.status}` };
      }
      const body: unknown = await readBoundedJson(
        response,
        VERCEL_EXCHANGE_MAX_BYTES,
        'exchange'
      ).catch(() => null);
      if (typeof body === 'object' && body !== null && 'token' in body) {
        if (typeof body.token === 'string' && body.token !== '') {
          return { kind: 'token', token: body.token };
        }
      }
      return { kind: 'failed', detail: 'the exchange answered no token' };
    } finally {
      timeout.clear();
    }
  };
}

/**
 * The identity a Vercel function presents to STS (`getIdentityToken` of `createHttpServiceTokens`).
 * Create it once per instance, at module scope; each call reads the function's own OIDC token from
 * `VERCEL_OIDC_TOKEN_FILE` or `process.env.VERCEL_OIDC_TOKEN` (never at module scope and never
 * from inbound request headers), and returns a token whose only audience is `stsAudience`, shared
 * across the deployment's instances through the Runtime Cache (decision Q49): used until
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
  const getBaseToken = options.getBaseToken ?? (() => getVercelRuntimeOidcToken());
  const fetchToken = async (baseToken: string): Promise<string> => {
    const result = await shared.get(baseToken, options.stsAudience, exchange);
    if (result.status === 'failed') {
      throw new Error(`no Vercel token for the STS audience: ${result.detail}`);
    }
    return result.token;
  };
  // `shared.get` coalesces on `${deployment}\n${audience}`, so concurrent cold callers share one
  // acquisition without a second pending map here.
  const get = async (): Promise<string> => await fetchToken(await getBaseToken());
  const isExchangedTokenHeld = async (): Promise<boolean> => {
    try {
      return await shared.peek(await getBaseToken(), options.stsAudience);
    } catch {
      return false;
    }
  };
  return Object.assign(get, {
    invalidate: async (token: string): Promise<boolean> => await shared.invalidate(token),
    isExchangedTokenHeld,
  });
}
