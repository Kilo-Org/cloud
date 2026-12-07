import 'server-only';
import * as z from 'zod';
import type { IdentityTokenSource } from '@kilocode/service-token-client';
import type { SharedCache } from '@kilocode/service-token-client/vercel';
import {
  GithubAppTokenResultSchema,
  STS_GITHUB_APP_TOKEN_HTTP_PATH,
  STS_ISSUERS,
  githubAppTokenResultHttpStatus,
} from '@kilocode/sts-contracts';
import { isConfirmedProductionRuntime, STS_URL } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { deploymentStsIdentity } from '@kilocode/web-shared/lib/sts-deployment-identity';
import { getCache } from '@vercel/functions';

/**
 * The token the admin GitHub reads use: a Vercel production deployment mints the Kilo Maintainer
 * installation token from STS (`services/sts/policy/web.yaml` grants the `web` workload the
 * `pull_requests: read` and `members: read` permissions on the Kilo-Org repositories those reads
 * cover), and every other runtime reads `GITHUB_ADMIN_STATS_TOKEN`: local development, tests,
 * previews and the staging environment.
 *
 * A GitHub App installation token lives one hour, so it is held until ten minutes before its end,
 * or for 45 minutes at most. STS counts the mints of the whole `web` workload against one hourly
 * budget, whatever instance or region asks (`GithubAppTokenDO`), so the deployment shares each
 * token through the Vercel Runtime Cache: a cold or parallel instance reuses the entry instead of
 * minting again. Vercel separates the preview and production cache partitions, so a preview never
 * reads this entry. The entry holds the token itself, like the exchanged identity beside it: code
 * that can use the production partition can read it.
 *
 * Instance memory sits in front of the shared entry, and one mint per instance serves every
 * concurrent read, so a warm instance pays no cache round trip and a cold one makes one STS call.
 */
const RENEW_BEFORE_MS = 10 * 60 * 1000;
const MAX_TOKEN_AGE_MS = 45 * 60 * 1000;
/** The OIDC token and its exchange: the exchange's shared algorithm gives up after 20 s. */
const IDENTITY_TIMEOUT_MS = 25 * 1000;
/** STS answers a mint within its own 30 s object deadline; this leaves room for transit. */
const STS_TIMEOUT_MS = 35 * 1000;
/** A refused identity token is dropped inside this bound, so a slow cache never holds the mint. */
const INVALIDATE_TIMEOUT_MS = 5 * 1000;
/** A Runtime Cache call slower than this fails open: an admin read never waits on the cache. */
const CACHE_TIMEOUT_MS = 1 * 1000;

const CACHE_NAMESPACE = 'github-admin-stats-token';
/** One token per deployment and region, so the key is a plain name and needs no hashing. */
const CACHE_KEY = 'kilo-maintainer-installation';

const CACHED_TOKEN_SCHEMA = z.object({
  token: z.string().min(1),
  renewAtMs: z.number().int().positive(),
});
type CachedToken = z.infer<typeof CACHED_TOKEN_SCHEMA>;

let identity: IdentityTokenSource | null = null;
let cached: CachedToken | null = null;
let minting: Promise<string> | null = null;
let runtimeCache: SharedCache | null = null;

/**
 * One Runtime Cache call under a short deadline. A cache that fails or answers late is the same
 * as no cache: the fallback goes on, and no cache error ever reaches a caller carrying a value.
 */
async function cacheWithin<T>(call: (cache: SharedCache) => Promise<T>, fallback: T): Promise<T> {
  const late = Promise.withResolvers<T>();
  const handle = setTimeout(() => late.resolve(fallback), CACHE_TIMEOUT_MS);
  const pending = Promise.resolve()
    .then(() => {
      // Created on first use, so a local runtime never asks Vercel for a cache it has none of.
      runtimeCache ??= getCache({
        namespace: CACHE_NAMESPACE,
        // The key is a plain name already; the default 32-bit key hash could let two share one.
        keyHashFunction: key => key,
      });
      return call(runtimeCache);
    })
    .catch(() => fallback);
  try {
    return await Promise.race([pending, late.promise]);
  } finally {
    clearTimeout(handle);
  }
}

/** The deployment's usable token, or null when it holds none or its renewal point has passed. */
async function readSharedToken(): Promise<CachedToken | null> {
  const value = await cacheWithin(cache => cache.get(CACHE_KEY), null);
  const parsed = CACHED_TOKEN_SCHEMA.safeParse(value);
  if (!parsed.success || Date.now() >= parsed.data.renewAtMs) return null;
  return parsed.data;
}

/** Shares the token until its renewal point; a cache that refuses costs another instance a mint. */
async function writeSharedToken(entry: CachedToken, nowMs: number): Promise<void> {
  const ttlSeconds = Math.ceil((entry.renewAtMs - nowMs) / 1000);
  if (ttlSeconds <= 0) return;
  await cacheWithin(cache => cache.set(CACHE_KEY, entry, { ttl: ttlSeconds }), undefined);
}

/**
 * Drops the exact token GitHub refused from the deployment's cache, only while it is still the
 * stored one: a concurrent instance may have written a newer token, which must survive.
 */
async function evictSharedToken(refusedToken: string): Promise<void> {
  const shared = await readSharedToken();
  if (shared === null || shared.token !== refusedToken) return;
  await cacheWithin(cache => cache.delete(CACHE_KEY), undefined);
}

/**
 * The identity token, or a rejection once `timeoutMs` passes first. The exchange itself keeps
 * running (the process shares it, so a later mint finds the token it produced); the abandoned
 * promise keeps its sink inside the race, so its rejection cannot surface as unhandled.
 */
async function identityTokenWithin(
  source: IdentityTokenSource,
  timeoutMs: number
): Promise<string> {
  const late = Promise.withResolvers<never>();
  const handle = setTimeout(
    () => late.reject(new Error('the identity exchange was not ready in time')),
    timeoutMs
  );
  try {
    return await Promise.race([Promise.resolve().then(() => source()), late.promise]);
  } finally {
    clearTimeout(handle);
  }
}

/**
 * Drops the identity token STS refused, bounded so a source that hangs can never hold the shared
 * mint open. A source that fails to write its refusal marker makes the next mint exchange again,
 * which is still the right answer, so its failure stays out of the refusal the caller sees.
 */
async function invalidateIdentity(
  source: IdentityTokenSource,
  token: string,
  timeoutMs: number
): Promise<void> {
  const pending = Promise.resolve(source.invalidate?.(token)).catch(() => false);
  const bound = Promise.withResolvers<void>();
  const handle = setTimeout(() => bound.resolve(), timeoutMs);
  try {
    await Promise.race([pending, bound.promise]);
  } finally {
    clearTimeout(handle);
  }
}

async function mintFromSts(): Promise<CachedToken> {
  // One exchanged Vercel identity per instance, shared through the deployment's cache.
  identity ??= deploymentStsIdentity(STS_ISSUERS.production);
  const source = identity;
  let identityToken: string;
  try {
    identityToken = await identityTokenWithin(source, IDENTITY_TIMEOUT_MS);
  } catch (error) {
    // The exchange's own error is untrusted: its message can echo the OIDC token or its body.
    const name = error instanceof Error ? error.name : 'Error';
    throw new Error(`No Vercel identity token for the STS audience (${name})`);
  }
  const url = `${STS_URL.replace(/\/+$/, '')}${STS_GITHUB_APP_TOKEN_HTTP_PATH}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${identityToken}`, 'Content-Type': 'application/json' },
      // The empty body takes the policy's whole grant: its repositories and both reads.
      body: '{}',
      // The request carries the identity token: a redirect is never followed.
      redirect: 'manual',
      signal: AbortSignal.timeout(STS_TIMEOUT_MS),
    });
  } catch (error) {
    // The request carried the identity token; only its failure's name reaches the caller.
    const name = error instanceof Error ? error.name : 'Error';
    throw new Error(`STS GitHub App token request failed (${name})`);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error(`STS GitHub App token request answered a redirect (${response.status})`);
  }
  const parsed = GithubAppTokenResultSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new Error('STS GitHub App token request answered no readable result');
  }
  const result = parsed.data;
  const expectedStatus = githubAppTokenResultHttpStatus(result);
  if (response.status !== expectedStatus) {
    throw new Error(
      `STS answered ${response.status} for a ${result.status} GitHub App token result`
    );
  }
  if (result.status !== 'ok') {
    if (result.status === 'denied' && result.reason === 'identity_rejected') {
      // The deployment's exchanged identity was refused: drop it so the next mint exchanges again.
      await invalidateIdentity(source, identityToken, INVALIDATE_TIMEOUT_MS);
    }
    const reason = 'reason' in result ? `: ${result.reason}` : '';
    throw new Error(`STS refused the GitHub App token (${result.status}${reason})`);
  }
  return {
    token: result.token,
    renewAtMs: Math.min(
      Date.parse(result.expiresAt) - RENEW_BEFORE_MS,
      Date.now() + MAX_TOKEN_AGE_MS
    ),
  };
}

/** Every runtime but a confirmed Vercel production deployment keeps the environment value. */
async function environmentToken(): Promise<string> {
  const token = await readServerSecret('GITHUB_ADMIN_STATS_TOKEN');
  if (!token) {
    throw new Error('Missing env var GITHUB_ADMIN_STATS_TOKEN; required for admin GitHub stats.');
  }
  return token;
}

/**
 * A token this instance may serve: the deployment's shared entry when it is still valid, otherwise
 * one mint written back for every other instance in the region.
 */
async function refreshToken(): Promise<string> {
  const shared = await readSharedToken();
  if (shared !== null) {
    cached = shared;
    return shared.token;
  }
  const entry = await mintFromSts();
  cached = entry;
  await writeSharedToken(entry, Date.now());
  return entry.token;
}

export async function getGitHubAdminStatsToken(): Promise<string> {
  if (!isConfirmedProductionRuntime()) return await environmentToken();
  if (STS_URL !== STS_ISSUERS.production) {
    throw new Error('STS_URL is not the production STS issuer this deployment mints from');
  }
  if (cached !== null && Date.now() < cached.renewAtMs) return cached.token;
  // One mint per instance: concurrent reads wait for the same answer, and a failure is shared.
  minting ??= refreshToken().finally(() => {
    minting = null;
  });
  return await minting;
}

/** Drops the exact installation token GitHub refused here and, in production, deployment-wide. */
async function evictToken(refusedToken: string): Promise<void> {
  if (cached !== null && cached.token === refusedToken) cached = null;
  // Only a production deployment ever writes the shared entry, so only it has one to drop.
  if (!isConfirmedProductionRuntime()) return;
  await evictSharedToken(refusedToken);
}

/**
 * Runs one GitHub request with the admin stats token. A 401 means GitHub refused the token itself
 * (a revoked installation token answers 401 before its hour is over), so the exact refused token
 * is dropped here and deployment-wide and the request repeats once with a fresh one. A concurrent
 * caller may have dropped it and minted its replacement first; the retry then uses that one, so
 * both callers answer from the single replacement instead of a stale 401. A replacement GitHub
 * refuses too is dropped and answered without a third request. Any other status, a 403 included,
 * reaches the caller untouched: GitHub uses 403 for a missing permission or a rate limit, where a
 * new token changes nothing and would spend the policy's hourly mints.
 */
export async function withGitHubAdminStatsToken(
  request: (token: string) => Promise<Response>
): Promise<Response> {
  const token = await getGitHubAdminStatsToken();
  let response = await request(token);
  if (response.status !== 401) return response;
  await evictToken(token);
  const retryToken = await getGitHubAdminStatsToken();
  // Nothing replaced the token (a cache that refused the eviction, or a race back to the same
  // entry): the identical refusal stands, so it is answered rather than sent again.
  if (retryToken === token) return response;
  await response.body?.cancel();
  response = await request(retryToken);
  if (response.status !== 401) return response;
  await evictToken(retryToken);
  await response.body?.cancel();
  return response;
}
