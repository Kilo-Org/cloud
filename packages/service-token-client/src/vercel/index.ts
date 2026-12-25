import { getVercelOidcToken } from '@vercel/oidc';
import { readBoundedJson, type IdentityTokenSource } from '@kilocode/sts-contracts';
import { clearableTimeout } from '../http';
import {
  SharedExchangedToken,
  type Exchange,
  type ExpectedVercelDeployment,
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
  ExpectedVercelDeployment,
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

/** Vercel system environment variables exposed to Functions at runtime. */
export type VercelRuntimeEnv = Readonly<Record<string, string | undefined>> & {
  VERCEL?: string;
  VERCEL_DEPLOYMENT_ID?: string;
  VERCEL_PROJECT_ID?: string;
  VERCEL_TARGET_ENV?: string;
  VERCEL_ENV?: string;
};

type RuntimePinning =
  | { ok: true; expected: ExpectedVercelDeployment | undefined }
  | { ok: false; detail: string };

function runtimePinningOf(env: VercelRuntimeEnv): RuntimePinning {
  const isVercel = env.VERCEL !== undefined && env.VERCEL !== '';
  const deploymentId = env.VERCEL_DEPLOYMENT_ID?.trim() || undefined;
  const projectId = env.VERCEL_PROJECT_ID?.trim() || undefined;
  const environment = env.VERCEL_TARGET_ENV?.trim() || env.VERCEL_ENV?.trim() || undefined;
  if (isVercel && deploymentId === undefined) {
    return {
      ok: false,
      detail: 'the Vercel runtime lacks VERCEL_DEPLOYMENT_ID to pin the OIDC base token',
    };
  }
  if (deploymentId === undefined && projectId === undefined && environment === undefined) {
    return { ok: true, expected: undefined };
  }
  return { ok: true, expected: { deploymentId, projectId, environment } };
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
  /** The function's own OIDC token; defaults to `getVercelOidcToken()` from `@vercel/oidc`. */
  getBaseToken?: () => Promise<string>;
  /** Defaults to one POST to `VERCEL_EXCHANGE_URL`. */
  exchange?: Exchange;
  settings?: Partial<SharedTokenSettings>;
  /**
   * Vercel runtime environment variables used to pin the base token's `deployment_id`,
   * `project_id` and `environment` claims to the running deployment; defaults to `process.env`.
   */
  runtime?: VercelRuntimeEnv;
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
        return {
          kind: 'failed',
          detail: `the exchange answered ${response.status}`,
          status: response.status,
        };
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
 * Create it once per instance, at module scope; each call reads the function's own OIDC token via
 * `getVercelOidcToken()`, pins its decoded deployment claims against the running deployment's
 * immutable Vercel system environment variables (`VERCEL_DEPLOYMENT_ID`, `VERCEL_PROJECT_ID`,
 * `VERCEL_TARGET_ENV`/`VERCEL_ENV`) so unverified request-context claims cannot select another
 * deployment's Runtime Cache entry, and returns a token whose only audience is `stsAudience`,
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
  const pinning = runtimePinningOf(options.runtime ?? process.env);
  const shared = new SharedExchangedToken(options.cache, {
    settings: options.settings,
    expectedDeployment: pinning.ok ? pinning.expected : undefined,
  });
  const exchange = options.exchange ?? vercelExchange();
  const getBaseToken = options.getBaseToken ?? (() => getVercelOidcToken());
  const fetchToken = async (baseToken: string): Promise<string> => {
    const result = await shared.get(baseToken, options.stsAudience, exchange);
    if (result.status === 'failed') {
      throw new Error(`no Vercel token for the STS audience: ${result.detail}`);
    }
    return result.token;
  };
  // `shared.get` coalesces on `${deployment}\n${audience}`, so concurrent cold callers share one
  // acquisition without a second pending map here.
  const get = async (): Promise<string> => {
    if (!pinning.ok) {
      throw new Error(`no Vercel token for the STS audience: ${pinning.detail}`);
    }
    return await fetchToken(await getBaseToken());
  };
  const isExchangedTokenHeld = async (): Promise<boolean> => {
    if (!pinning.ok) return false;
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
