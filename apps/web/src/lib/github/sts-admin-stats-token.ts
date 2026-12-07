import 'server-only';
import * as z from 'zod';
import type { IdentityTokenSource } from '@kilocode/service-token-client';
import type { Clock, SharedCache } from '@kilocode/service-token-client/vercel';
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
 * STS counts the mints of the whole `web` workload against one hourly budget, whatever instance or
 * region asks. A cold deployment would exhaust it, so the deployment shares one installation token
 * through the Vercel Runtime Cache, coordinated like the exchanged identity of
 * `SharedExchangedToken` (`packages/service-token-client/src/vercel/shared-token.ts`, Decision
 * D10): instance memory first, then the shared entry; a miss spreads over a short jitter, one
 * claim marker lets a single instance mint, and every other read polls for the token that instance
 * publishes. Vercel separates the preview and production cache partitions, so a preview never
 * reads this entry. The entry holds the token itself, like the exchanged identity beside it: code
 * that can use the production partition can read it.
 *
 * A refusal is a tombstone, never a delete: `refused:<sha256 of the token>` marks the exact token
 * for an hour, every read treats a tombstoned entry as a miss and mints a replacement, and no
 * instance ever deletes the shared entry. A late 401 for an older token therefore cannot remove a
 * newer token another instance already published.
 */
const RENEW_BEFORE_MS = 10 * 60 * 1000;
const MAX_TOKEN_AGE_MS = 45 * 60 * 1000;
/** The OIDC token and its exchange: the exchange's shared algorithm gives up after 20 s. */
const IDENTITY_TIMEOUT_MS = 25 * 1000;
/** STS answers a mint within its own 30 s object deadline; this leaves room for transit. */
const STS_TIMEOUT_MS = 35 * 1000;
/** A refused identity token is dropped inside this bound, so a slow cache never holds the mint. */
const INVALIDATE_TIMEOUT_MS = 5 * 1000;

const CACHE_NAMESPACE = 'github-admin-stats-token';
/** One token per deployment and region, so the key is a plain name and needs no hashing. */
const MAIN_KEY = 'kilo-maintainer-installation';
const CLAIM_KEY = `${MAIN_KEY}:claim`;
const REFUSED_PREFIX = 'refused:';

const SYSTEM_CLOCK: Clock = {
  now: () => Date.now(),
  sleep: ms => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  },
  random: () => Math.random(),
};

const CACHED_TOKEN_SCHEMA = z.object({
  token: z.string().min(1),
  renewAtMs: z.number().int().positive(),
});
type CachedToken = z.infer<typeof CACHED_TOKEN_SCHEMA>;

const CLAIM_SCHEMA = z.object({ owner: z.string().min(1) });
const REFUSAL_SCHEMA = z.object({ refused: z.literal(true) });

/** Coordination timings and cache bounds; tests pass small values with an instant clock. */
type SharedInstallationTokenSettings = {
  /** A miss spreads over this jitter before the claim, so a cold wave does not all claim. */
  jitterMs: number;
  /** How long after writing the claim its owner waits to read it back. */
  settleMs: number;
  /** The first poll wait; each poll doubles it up to `pollMaxMs`. */
  pollIntervalMs: number;
  pollMaxMs: number;
  /** How long a read waits for the claim owner's token before answering a failure. */
  pollDeadlineMs: number;
  /** One Runtime Cache call slower than this fails open. */
  cacheTimeoutMs: number;
  /** The claim marker's life; a holder that failed leaves the claim to expire. */
  claimTtlSeconds: number;
  /** A refusal tombstone outlives every installation token GitHub can mint from it. */
  refusedTtlSeconds: number;
};

const DEFAULT_SETTINGS: SharedInstallationTokenSettings = {
  jitterMs: 250,
  settleMs: 100,
  pollIntervalMs: 50,
  pollMaxMs: 400,
  pollDeadlineMs: 30_000,
  cacheTimeoutMs: 1_000,
  claimTtlSeconds: 45,
  refusedTtlSeconds: 60 * 60,
};

/**
 * STS answered `limited` (HTTP 429): the workload spent its hourly mints. The claim holder polls
 * for a token a peer may still publish instead of failing its read at once.
 */
export class MintRateLimitedError extends Error {
  override readonly name = 'MintRateLimitedError';
}

/** A token's SHA-256 in hex: the tombstone key names no token and reveals none. */
async function tokenDigest(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The installation token one deployment shares. Keep one per instance (module scope): its memory
 * holds finished tokens only, never a pending mint.
 */
export class SharedInstallationToken {
  private readonly cache: () => SharedCache;
  private readonly mint: () => Promise<CachedToken>;
  private readonly settings: SharedInstallationTokenSettings;
  private readonly clock: Clock;
  /** Tokens this instance refused, so a late read cannot restore one before its tombstone lands. */
  private readonly refused = new Set<string>();
  private cached: CachedToken | null = null;
  private minting: Promise<string> | null = null;

  constructor(
    cache: () => SharedCache,
    options: {
      mint: () => Promise<CachedToken>;
      settings?: Partial<SharedInstallationTokenSettings>;
      clock?: Clock;
    }
  ) {
    this.cache = cache;
    this.mint = options.mint;
    this.settings = { ...DEFAULT_SETTINGS, ...options.settings };
    this.clock = options.clock ?? SYSTEM_CLOCK;
  }

  /** The token this instance may serve: memory, the shared entry, or one coordinated mint. */
  async get(): Promise<string> {
    if (this.cached !== null && this.clock.now() < this.cached.renewAtMs) return this.cached.token;
    // One refresh per instance: concurrent reads wait for the same answer, and a failure is shared.
    this.minting ??= this.refresh().finally(() => {
      this.minting = null;
    });
    return await this.minting;
  }

  /**
   * Drops the exact token GitHub refused: from memory here, and as a deployment-wide tombstone.
   * The shared entry is never deleted, so a late refusal of an older token can never remove a
   * newer token another instance already published.
   */
  async evict(refusedToken: string): Promise<void> {
    if (this.cached !== null && this.cached.token === refusedToken) this.cached = null;
    if (this.refused.size >= 64) {
      const oldest = this.refused.values().next().value;
      if (oldest !== undefined) this.refused.delete(oldest);
    }
    this.refused.add(refusedToken);
    const key = `${REFUSED_PREFIX}${await tokenDigest(refusedToken)}`;
    await this.cacheCall(
      cache => cache.set(key, { refused: true }, { ttl: this.settings.refusedTtlSeconds }),
      undefined
    );
  }

  private async refresh(): Promise<string> {
    const shared = await this.readShared();
    if (shared !== null) return this.adopt(shared);

    // A miss on a cold wave: wait out the jitter, then look for a token a peer just published.
    await this.clock.sleep(Math.floor(this.clock.random() * this.settings.jitterMs));
    const afterJitter = await this.readShared();
    if (afterJitter !== null) return this.adopt(afterJitter);

    const claim = await this.claim();
    if (claim.degraded) {
      // The claim did not read back: the cache keeps nothing, so no peer could share a token.
      return await this.publish(await this.mint());
    }
    if (claim.owned) {
      try {
        const token = await this.publish(await this.mint());
        // The token is published, so the claim has done its work: a later refresh here may claim
        // at once instead of waiting out the marker.
        await this.releaseClaim(claim.owner);
        return token;
      } catch (error) {
        if (error instanceof MintRateLimitedError) {
          return await this.pollForShared(error, claim.owner);
        }
        await this.releaseClaim(claim.owner);
        throw error;
      }
    }
    return await this.pollForShared(null, null);
  }

  /**
   * One claim marker decides who mints (the Runtime Cache has no lock, so the last writer wins).
   * A marker that does not read back means the cache keeps nothing: degraded mode, where this read
   * mints directly once because no peer could publish for it.
   */
  private async claim(): Promise<{ owned: boolean; degraded: boolean; owner: string | null }> {
    if ((await this.readClaim()) !== null) return { owned: false, degraded: false, owner: null };
    const owner = crypto.randomUUID();
    await this.cacheCall(
      cache => cache.set(CLAIM_KEY, { owner }, { ttl: this.settings.claimTtlSeconds }),
      undefined
    );
    await this.clock.sleep(this.settings.settleMs);
    const marker = await this.readClaim();
    if (marker === null) return { owned: false, degraded: true, owner };
    return { owned: marker.owner === owner, degraded: false, owner };
  }

  private async readClaim(): Promise<{ owner: string } | null> {
    const parsed = CLAIM_SCHEMA.safeParse(
      await this.cacheCall(cache => cache.get(CLAIM_KEY), null)
    );
    return parsed.success ? parsed.data : null;
  }

  /** Frees a claim this instance wrote after a definitive failure, so the next read may claim. */
  private async releaseClaim(owner: string | null): Promise<void> {
    if (owner === null) return;
    const marker = await this.readClaim();
    if (marker === null || marker.owner !== owner) return;
    await this.cacheCall(cache => cache.delete(CLAIM_KEY), undefined);
  }

  /**
   * Waits for the claim holder to publish a token, or for the claim to expire when its holder
   * failed, in which case one poller takes over. A holder that answered 429 keeps its claim: a
   * second mint would spend the same hourly budget, so it polls like the rest until the deadline.
   */
  private async pollForShared(
    limited: MintRateLimitedError | null,
    heldOwner: string | null
  ): Promise<string> {
    const deadline = this.clock.now() + this.settings.pollDeadlineMs;
    let wait = this.settings.pollIntervalMs;
    let owner = heldOwner;
    while (this.clock.now() < deadline) {
      await this.clock.sleep(Math.floor(wait / 2 + this.clock.random() * (wait / 2)));
      wait = Math.min(wait * 2, this.settings.pollMaxMs);

      const shared = await this.readShared();
      if (shared !== null) return this.adopt(shared);
      if (owner !== null || (await this.readClaim()) !== null) continue;

      // The claim expired without a token: its holder failed, so this read continues the work.
      const claim = await this.claim();
      if (claim.degraded) return await this.publish(await this.mint());
      if (!claim.owned) continue;
      owner = claim.owner;
      try {
        const token = await this.publish(await this.mint());
        await this.releaseClaim(claim.owner);
        return token;
      } catch (error) {
        if (!(error instanceof MintRateLimitedError)) {
          await this.releaseClaim(claim.owner);
          throw error;
        }
      }
    }
    if (owner !== null) await this.releaseClaim(owner);
    throw (
      limited ??
      new Error('No shared GitHub App installation token before the coordination deadline')
    );
  }

  /**
   * Publishes a freshly minted token before this instance serves it: the shared write has settled
   * (succeeded or failed open) before any caller can hold the token and report a 401 for it, and a
   * tombstone a peer wrote while that write ran is checked again. A refused token is never served.
   */
  private async publish(entry: CachedToken): Promise<string> {
    if (await this.isRefused(entry.token)) {
      throw new Error('The minted GitHub App installation token was already refused');
    }
    await this.writeShared(entry);
    if (await this.isRefused(entry.token)) {
      throw new Error('The minted GitHub App installation token was already refused');
    }
    this.cached = entry;
    return entry.token;
  }

  private adopt(entry: CachedToken): string {
    this.cached = entry;
    return entry.token;
  }

  /** The shared token, unless it is missing, past its renewal point, or tombstoned as refused. */
  private async readShared(): Promise<CachedToken | null> {
    const parsed = CACHED_TOKEN_SCHEMA.safeParse(
      await this.cacheCall(cache => cache.get(MAIN_KEY), null)
    );
    if (!parsed.success || this.clock.now() >= parsed.data.renewAtMs) return null;
    if (await this.isRefused(parsed.data.token)) return null;
    return parsed.data;
  }

  /** Shares the token until its renewal point; a refusing cache costs another instance a mint. */
  private async writeShared(entry: CachedToken): Promise<void> {
    const ttlSeconds = Math.ceil((entry.renewAtMs - this.clock.now()) / 1000);
    if (ttlSeconds <= 0) return;
    await this.cacheCall(cache => cache.set(MAIN_KEY, entry, { ttl: ttlSeconds }), undefined);
  }

  /** Whether this exact token was refused here or deployment-wide (a tombstone), bounded. */
  private async isRefused(token: string): Promise<boolean> {
    if (this.refused.has(token)) return true;
    const key = `${REFUSED_PREFIX}${await tokenDigest(token)}`;
    return REFUSAL_SCHEMA.safeParse(await this.cacheCall(cache => cache.get(key), null)).success;
  }

  /**
   * One Runtime Cache call under a short deadline. A cache that fails or answers late is the same
   * as no cache: the fallback goes on, and no cache error ever reaches a caller carrying a value.
   */
  private async cacheCall<T>(call: (cache: SharedCache) => Promise<T>, fallback: T): Promise<T> {
    const late = Promise.withResolvers<T>();
    const handle = setTimeout(() => late.resolve(fallback), this.settings.cacheTimeoutMs);
    const pending = Promise.resolve()
      .then(() => call(this.cache()))
      .catch(() => fallback);
    try {
      return await Promise.race([pending, late.promise]);
    } finally {
      clearTimeout(handle);
    }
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
    const message = `STS refused the GitHub App token (${result.status}${reason})`;
    if (result.status === 'limited') throw new MintRateLimitedError(message);
    throw new Error(message);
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

let identity: IdentityTokenSource | null = null;
let source: SharedInstallationToken | null = null;
let runtimeCache: SharedCache | null = null;

/**
 * The deployment's shared installation token. Created on first use, so a local runtime never asks
 * Vercel for a cache it has none of; a cache call that fails there falls open to one mint.
 */
function sharedInstallationToken(): SharedInstallationToken {
  source ??= new SharedInstallationToken(
    () => {
      runtimeCache ??= getCache({
        namespace: CACHE_NAMESPACE,
        // The keys are digests or plain names; the default 32-bit hash could let two share one.
        keyHashFunction: key => key,
      });
      return runtimeCache;
    },
    { mint: mintFromSts }
  );
  return source;
}

export async function getGitHubAdminStatsToken(): Promise<string> {
  if (!isConfirmedProductionRuntime()) return await environmentToken();
  if (STS_URL !== STS_ISSUERS.production) {
    throw new Error('STS_URL is not the production STS issuer this deployment mints from');
  }
  return await sharedInstallationToken().get();
}

/** Drops the exact installation token GitHub refused, here and deployment-wide (a tombstone). */
async function evictToken(refusedToken: string): Promise<void> {
  // Only a production deployment ever mints and shares one; every other runtime has none to drop.
  if (!isConfirmedProductionRuntime()) return;
  await sharedInstallationToken().evict(refusedToken);
}

/**
 * Runs one GitHub request with the admin stats token. A 401 means GitHub refused the token itself
 * (a revoked installation token answers 401 before its hour is over), so the exact refused token
 * is tombstoned here and deployment-wide and the request repeats once with a fresh one. The refused
 * body is released before the replacement is acquired, so a refresh failure surfaces its own error
 * instead of a body-read one. A concurrent caller may have published the replacement first; the
 * retry then uses that token, so both callers answer from one replacement instead of a stale 401.
 * A replacement GitHub refuses too is tombstoned and answered without a third request. Any other
 * status, a 403 included, reaches the caller untouched: GitHub uses 403 for a missing permission or
 * a rate limit, where a new token changes nothing and would spend the policy's hourly mints.
 */
export async function withGitHubAdminStatsToken(
  request: (token: string) => Promise<Response>
): Promise<Response> {
  const token = await getGitHubAdminStatsToken();
  let response = await request(token);
  if (response.status !== 401) return response;
  // Callers read only the status of a refused response, so its body is released at once: a refresh
  // that then fails must surface its own error, not one from a body that is never read.
  await response.body?.cancel().catch(() => {});
  await evictToken(token);
  const retryToken = await getGitHubAdminStatsToken();
  // Only a cache that failed to take the tombstone can hand back the identical refused token; the
  // identical refusal then stands, and its already-released body is what the caller receives.
  if (retryToken === token) return response;
  response = await request(retryToken);
  if (response.status !== 401) return response;
  await evictToken(retryToken);
  await response.body?.cancel().catch(() => {});
  return response;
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
