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
import { getRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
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
 * region asks, so the deployment shares one installation token through the Vercel Runtime Cache
 * and admits one minter at a time through Redis:
 *
 * 1. Instance memory, then the shared entry; a miss spreads over a short jitter and re-reads.
 * 2. Still a miss: `SET claimKey <owner> NX EX 45` in the shared Redis admits exactly one owner;
 *    Redis holds no token, only the owner's random id. When Redis is unconfigured or unavailable,
 *    a Runtime Cache marker with a settle window is the fallback, so a local or degraded runtime
 *    still coordinates. A won claim first re-reads the shared entry: an owner that published and
 *    released just before left a token, and minting again would spend the budget for nothing.
 * 3. Only the owner calls STS; every other read polls the shared entry with backoff and jitter
 *    until the token appears. The ordered bounds guarantee a waiter never gives up on a live
 *    owner: identity ≤ 10 s and the whole mint ≤ 35 s < the 40 s wait < the 45 s claim.
 * 4. A refusal is a tombstone, never a delete: `refused:<sha256 of the token>` marks the exact
 *    token for an hour, every read treats a tombstoned entry as a miss and mints a replacement,
 *    and no instance ever deletes the shared entry. A late 401 for an older token therefore
 *    cannot remove a newer token another instance already published.
 *
 * A claim Redis takes after its deadline is released at once, and a fallback owner's marker is
 * respected when Redis recovers mid-mint. A shared write that settles after a newer one restores
 * the newer entry, and a token evicted while its mint or claim release ran is never served.
 */
const RENEW_BEFORE_MS = 10 * 60 * 1000;
const MAX_TOKEN_AGE_MS = 45 * 60 * 1000;
/** The OIDC token and its exchange, bounded inside the mint's own deadline. */
const IDENTITY_TIMEOUT_MS = 10 * 1000;
/** Identity and the STS call together end by this budget, so a 40 s waiter always covers a mint. */
const MINT_DEADLINE_MS = 35 * 1000;
/** A refused identity token is dropped inside this bound, so a slow cache never holds the mint. */
const INVALIDATE_TIMEOUT_MS = 5 * 1000;
/** One Redis claim command slower than this means Redis is unavailable: fail open to the marker. */
const CLAIM_LOCK_TIMEOUT_MS = 1 * 1000;
/** A shared publish slower than this serves anyway; its late settlement reconciles when it lands. */
const PUBLISH_TIMEOUT_MS = 5 * 1000;

const CACHE_NAMESPACE = 'github-admin-stats-token';
/** One token per deployment and region, so the key is a plain name and needs no hashing. */
const MAIN_KEY = 'kilo-maintainer-installation';
const CLAIM_KEY = `${MAIN_KEY}:claim`;
/** The Redis claim key; Redis holds only the owner's random id, never a token. */
const REDIS_CLAIM_KEY = `kilo:${CACHE_NAMESPACE}:claim`;
const REFUSED_PREFIX = 'refused:';
/** A mint whose exact token was tombstoned while it ran is never published, served or remembered. */
const REFUSED_MINT_MESSAGE = 'The minted GitHub App installation token was already refused';

/** Deletes a claim only while it still holds this owner: a late owner cannot release another's. */
const RELEASE_CLAIM_SCRIPT = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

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

/** A claim attempt's answer: this read owns it, another does, or Redis cannot answer. */
export type ClaimAdmission = 'acquired' | 'held' | 'unavailable';

/**
 * The shared claim a single minter is admitted through. Redis (`SET NX EX` + a compare-and-delete
 * Lua script) is the atomic implementation; tests and degraded runtimes inject another.
 */
export type ClaimLock = {
  acquire(key: string, owner: string, ttlSeconds: number): Promise<ClaimAdmission>;
  release(key: string, owner: string): Promise<void>;
};

/** What an operation bounded by the claim deadline answers when the deadline comes first. */
const LATE: unique symbol = Symbol('late');

/**
 * One Redis command under the claim deadline; a slow or failing Redis is no Redis. A client that
 * arrives after the deadline never sees the command, so a late acquisition cannot submit a claim
 * the caller already gave up on; a command that lands after it hands its value to `settledLate`,
 * so a claim Redis did take is released instead of blocking every peer for its whole 45 s life.
 */
async function redisWithin<T>(
  operation: (redis: RedisClient) => Promise<T>,
  settledLate: (value: T) => void = () => {}
): Promise<T | typeof LATE> {
  let late = false;
  const deadline = Promise.withResolvers<typeof LATE>();
  const handle = setTimeout(() => {
    late = true;
    deadline.resolve(LATE);
  }, CLAIM_LOCK_TIMEOUT_MS);
  const pending = (async (): Promise<T | typeof LATE> => {
    try {
      const redis = await getRedisClient();
      if (late) return LATE;
      const answer = await operation(redis);
      if (late) {
        settledLate(answer);
        return LATE;
      }
      return answer;
    } catch {
      return LATE;
    }
  })();
  try {
    return await Promise.race<T | typeof LATE>([pending, deadline.promise]);
  } finally {
    clearTimeout(handle);
  }
}

/**
 * The deployment's atomic claim. `SET NX EX` admits one owner; the Lua release deletes the claim
 * only while it still names that owner, so an owner whose claim expired cannot delete the next
 * owner's. Every command fails open after the claim deadline, and Redis never holds a token.
 */
export const redisClaimLock: ClaimLock = {
  async acquire(key, owner, ttlSeconds) {
    const answer = await redisWithin(
      redis => redis.set(key, owner, { nx: true, ex: ttlSeconds }),
      value => {
        // Redis took the claim after the deadline: free it under the owner check at once.
        if (value === 'OK') void redisClaimLock.release(key, owner);
      }
    );
    if (answer === LATE) return 'unavailable';
    return answer === 'OK' ? 'acquired' : 'held';
  },
  async release(key, owner) {
    await redisWithin(redis => redis.eval(RELEASE_CLAIM_SCRIPT, [key], [owner]));
  },
};

/** Coordination timings and cache bounds; tests pass small values with an instant clock. */
type SharedInstallationTokenSettings = {
  /** A miss spreads over this jitter before the claim, so a cold wave does not all claim. */
  jitterMs: number;
  /** How long after writing the fallback marker its owner waits to read it back. */
  settleMs: number;
  /** The first poll wait; each poll doubles it up to `pollMaxMs`. */
  pollIntervalMs: number;
  pollMaxMs: number;
  /** How long a read waits for the claim owner's token; longer than one mint's 35 s budget. */
  waitDeadlineMs: number;
  /** One Runtime Cache call slower than this fails open. */
  cacheTimeoutMs: number;
  /** How long a publish waits for the shared write before serving and reconciling later. */
  publishTimeoutMs: number;
  /** The claim's life; longer than the wait deadline, so a live owner's claim never expires. */
  claimTtlSeconds: number;
  /** A refusal tombstone outlives every installation token GitHub can mint from it. */
  refusedTtlSeconds: number;
};

const DEFAULT_SETTINGS: SharedInstallationTokenSettings = {
  jitterMs: 250,
  settleMs: 100,
  pollIntervalMs: 50,
  pollMaxMs: 400,
  waitDeadlineMs: 40_000,
  cacheTimeoutMs: 1_000,
  publishTimeoutMs: PUBLISH_TIMEOUT_MS,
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

type Claim =
  | { kind: 'owned'; owner: string; mode: 'redis' | 'cache' }
  | { kind: 'published'; entry: CachedToken }
  | { kind: 'held' }
  | { kind: 'degraded'; owner: string };

/**
 * The installation token one deployment shares. Keep one per instance (module scope): its memory
 * holds finished tokens only, never a pending mint.
 */
export class SharedInstallationToken {
  private readonly cache: () => SharedCache;
  private readonly lock: ClaimLock;
  private readonly mint: () => Promise<CachedToken>;
  private readonly settings: SharedInstallationTokenSettings;
  private readonly clock: Clock;
  /** Tokens this instance refused, so a late read cannot restore one before its tombstone lands. */
  private readonly refused = new Set<string>();
  private cached: CachedToken | null = null;
  private minting: Promise<string> | null = null;
  /** The newest entry this instance published, so a slower older write cannot leave it replaced. */
  private published: { seq: number; entry: CachedToken } | null = null;
  private publishSeq = 0;

  constructor(
    cache: () => SharedCache,
    options: {
      mint: () => Promise<CachedToken>;
      lock?: ClaimLock;
      settings?: Partial<SharedInstallationTokenSettings>;
      clock?: Clock;
    }
  ) {
    this.cache = cache;
    this.lock = options.lock ?? redisClaimLock;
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
    if (claim.kind === 'published') return this.adopt(claim.entry);
    if (claim.kind === 'degraded') {
      // The cache kept no claim marker: it keeps nothing, so no peer could share a token.
      return await this.servePublished(await this.publish(await this.mint()));
    }
    if (claim.kind === 'owned') {
      try {
        const entry = await this.publish(await this.mint());
        // Released before the token reaches memory or the caller: an eviction during the release
        // still wins, and the claim never outlives a mint that already published its token.
        await this.releaseClaim(claim.owner, claim.mode);
        return await this.servePublished(entry);
      } catch (error) {
        if (error instanceof MintRateLimitedError) {
          return await this.pollForShared(error, claim);
        }
        await this.releaseClaim(claim.owner, claim.mode);
        throw error;
      }
    }
    return await this.pollForShared(null, null);
  }

  /**
   * Wins the right to mint. Redis `SET NX EX` admits exactly one owner atomically; when Redis is
   * unconfigured or unavailable, the Runtime Cache marker with its settle window is the fallback,
   * so a local or degraded runtime still coordinates. Every win re-reads the shared entry first:
   * an owner that published and released just before left a token, and minting again would spend
   * the budget for a token that already exists.
   */
  private async claim(): Promise<Claim> {
    const owner = crypto.randomUUID();
    const admission = await this.lock.acquire(
      REDIS_CLAIM_KEY,
      owner,
      this.settings.claimTtlSeconds
    );
    if (admission === 'held') return { kind: 'held' };
    if (admission === 'unavailable') return await this.settleClaim(owner);
    const published = await this.readShared();
    if (published !== null) {
      // Another owner published between this read's miss and its claim: serve that token.
      await this.releaseClaim(owner, 'redis');
      return { kind: 'published', entry: published };
    }
    // Redis recovered while a fallback owner still holds the marker: its mint is the one in
    // flight, so this read waits for it instead of minting an overlapping token.
    const fallback = await this.readClaimMarker();
    if (fallback !== null && fallback.owner !== owner) {
      await this.releaseClaim(owner, 'redis');
      return { kind: 'held' };
    }
    // The marker is the pollers' hint; it is not what admits the minter.
    await this.writeClaimMarker(owner);
    return { kind: 'owned', owner, mode: 'redis' };
  }

  /** The fallback admission when Redis cannot answer: a cache marker with a settle window. */
  private async settleClaim(owner: string): Promise<Claim> {
    if ((await this.readClaimMarker()) !== null) return { kind: 'held' };
    await this.writeClaimMarker(owner);
    await this.clock.sleep(this.settings.settleMs);
    const marker = await this.readClaimMarker();
    if (marker === null) return { kind: 'degraded', owner };
    if (marker.owner !== owner) return { kind: 'held' };
    const published = await this.readShared();
    if (published !== null) {
      await this.releaseClaim(owner, 'cache');
      return { kind: 'published', entry: published };
    }
    return { kind: 'owned', owner, mode: 'cache' };
  }

  private async readClaimMarker(): Promise<{ owner: string } | null> {
    const parsed = CLAIM_SCHEMA.safeParse(
      await this.cacheCall(cache => cache.get(CLAIM_KEY), null)
    );
    return parsed.success ? parsed.data : null;
  }

  private async writeClaimMarker(owner: string): Promise<void> {
    await this.cacheCall(
      cache => cache.set(CLAIM_KEY, { owner }, { ttl: this.settings.claimTtlSeconds }),
      undefined
    );
  }

  /**
   * Frees a claim this instance won, under the mechanism that admitted it. The Redis release is a
   * compare-and-delete, so a late owner never frees another's; the marker goes only while it still
   * names this owner.
   */
  private async releaseClaim(owner: string | null, mode: 'redis' | 'cache' | null): Promise<void> {
    if (owner === null) return;
    if (mode === 'redis') await this.lock.release(REDIS_CLAIM_KEY, owner);
    const marker = await this.readClaimMarker();
    if (marker === null || marker.owner !== owner) return;
    await this.cacheCall(cache => cache.delete(CLAIM_KEY), undefined);
  }

  /**
   * Waits for the claim holder to publish a token, or for the claim marker to disappear when its
   * holder failed, in which case one poller claims. A holder that answered 429 keeps its claim: a
   * second mint would spend the same hourly budget, so it polls like the rest until the deadline.
   * The wait deadline is shorter than the claim's life, so a live owner's claim is never taken.
   * A sleep never runs past the deadline and the wake re-checks it, so no takeover or mint starts
   * after the wait; any claim this read holds is released before its answer, even a peer's token.
   */
  private async pollForShared(
    limited: MintRateLimitedError | null,
    held: Extract<Claim, { kind: 'owned' }> | null
  ): Promise<string> {
    const deadline = this.clock.now() + this.settings.waitDeadlineMs;
    let wait = this.settings.pollIntervalMs;
    /** The claim this read holds, released however this wait ends. */
    let claim = held;
    try {
      while (this.clock.now() < deadline) {
        const pause = Math.floor(wait / 2 + this.clock.random() * (wait / 2));
        await this.clock.sleep(Math.min(pause, Math.max(0, deadline - this.clock.now())));
        wait = Math.min(wait * 2, this.settings.pollMaxMs);
        // Waking at the deadline ends the wait: no takeover or mint starts past it.
        if (this.clock.now() >= deadline) break;

        const shared = await this.readShared();
        if (shared !== null) return this.adopt(shared);
        if (claim !== null || (await this.readClaimMarker()) !== null) continue;

        // The marker disappeared without a token: its holder failed, so this read claims instead.
        const next = await this.claim();
        if (next.kind === 'published') return this.adopt(next.entry);
        if (next.kind === 'degraded') {
          return await this.servePublished(await this.publish(await this.mint()));
        }
        if (next.kind !== 'owned') continue;
        claim = next;
        try {
          const entry = await this.publish(await this.mint());
          await this.releaseClaim(claim.owner, claim.mode);
          claim = null;
          return await this.servePublished(entry);
        } catch (error) {
          if (!(error instanceof MintRateLimitedError)) {
            // The claim may already be released when serving the published token failed.
            if (claim !== null) {
              await this.releaseClaim(claim.owner, claim.mode);
              claim = null;
            }
            throw error;
          }
        }
      }
      throw (
        limited ??
        new Error('No shared GitHub App installation token before the coordination deadline')
      );
    } finally {
      // A peer's token still ends this read's claim: the finally runs before it is served.
      if (claim !== null) await this.releaseClaim(claim.owner, claim.mode);
    }
  }

  /**
   * Publishes a freshly minted token before this instance serves it: the shared write has settled
   * (succeeded or failed open) before any caller can hold the token and report a 401 for it, and a
   * tombstone a peer wrote while that write ran is checked again. A refused token is never served
   * and never reaches memory; the caller serves it only after releasing the claim.
   */
  private async publish(entry: CachedToken): Promise<CachedToken> {
    if (await this.isRefused(entry.token)) throw new Error(REFUSED_MINT_MESSAGE);
    await this.writeShared(entry);
    if (await this.isRefused(entry.token)) throw new Error(REFUSED_MINT_MESSAGE);
    return entry;
  }

  /**
   * Serves a token this instance published: after its claim is released, and only while that exact
   * token is still live. An eviction during the mint or the release must not fill memory or answer
   * the pending read with a token GitHub already refused.
   */
  private async servePublished(entry: CachedToken): Promise<string> {
    if (await this.isRefused(entry.token)) throw new Error(REFUSED_MINT_MESSAGE);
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

  /**
   * Shares the token until its renewal point; a refusing cache costs another instance a mint. The
   * write is awaited up to the publish budget (and the token's remaining life), and a slower older
   * write that settles after a newer one restores the newest entry instead of leaving it replaced.
   */
  private async writeShared(entry: CachedToken): Promise<void> {
    const ttlSeconds = Math.ceil((entry.renewAtMs - this.clock.now()) / 1000);
    if (ttlSeconds <= 0) return;
    const seq = (this.publishSeq += 1);
    this.published = { seq, entry };
    const write = Promise.resolve()
      .then(() => this.cache().set(MAIN_KEY, entry, { ttl: ttlSeconds }))
      .then(
        () => {
          // This write may have landed after a newer one: put the newest live entry back.
          void this.restoreNewest(seq);
        },
        () => undefined
      );
    await this.settleWithin(
      write,
      Math.min(this.settings.publishTimeoutMs, entry.renewAtMs - this.clock.now())
    );
  }

  /**
   * Restores the newest entry this instance published when an older, slower write settled last, so
   * a timed-out publish can never leave its own older token over its replacement. A tombstoned or
   * expired entry is already a miss to every reader, so it is not restored.
   */
  private async restoreNewest(settledSeq: number): Promise<void> {
    const newest = this.published;
    if (newest === null || newest.seq === settledSeq) return;
    if (await this.isRefused(newest.entry.token)) return;
    const ttlSeconds = Math.ceil((newest.entry.renewAtMs - this.clock.now()) / 1000);
    if (ttlSeconds <= 0) return;
    await this.cacheCall(
      cache => cache.set(MAIN_KEY, newest.entry, { ttl: ttlSeconds }),
      undefined
    );
  }

  /** Waits for a publish at most `budgetMs`; a slower write reconciles through its own hook. */
  private async settleWithin(write: Promise<void>, budgetMs: number): Promise<void> {
    const late = Promise.withResolvers<void>();
    const handle = setTimeout(() => late.resolve(), Math.max(0, budgetMs));
    try {
      await Promise.race([write, late.promise]);
    } finally {
      clearTimeout(handle);
    }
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
  // Identity and the STS call share one budget: no mint outlives the waiters' deadline.
  const deadline = Date.now() + MINT_DEADLINE_MS;
  let identityToken: string;
  try {
    identityToken = await identityTokenWithin(
      source,
      Math.min(IDENTITY_TIMEOUT_MS, deadline - Date.now())
    );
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
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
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
      // The deployment's exchanged identity was refused: drop it so the next mint exchanges again,
      // inside whatever is left of this mint's deadline instead of a fresh 5 s on top of it.
      const invalidateMs = Math.min(INVALIDATE_TIMEOUT_MS, Math.max(0, deadline - Date.now()));
      if (invalidateMs > 0) await invalidateIdentity(source, identityToken, invalidateMs);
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
 * Vercel for a cache it has none of; a cache or Redis call that fails there falls open.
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
  // The refused body is released before its tombstone write and before the answer is returned.
  await response.body?.cancel().catch(() => {});
  await evictToken(retryToken);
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
