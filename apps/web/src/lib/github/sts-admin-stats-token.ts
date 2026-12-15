import { createHash } from 'node:crypto';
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
import { PREVIOUS_PRODUCTION_STS_ISSUER } from '@kilocode/web-shared/lib/sts-deployment';
import { getRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { deploymentStsIdentity } from '@kilocode/web-shared/lib/sts-deployment-identity';
import { getCache } from '@vercel/functions';

/**
 * The token the admin GitHub reads use: a Vercel production deployment mints the Kilo Maintainer
 * installation token from STS (`services/sts/policy/web.yaml` grants the `web` workload the
 * `pull_requests: read` and `members: read` permissions on the Kilo-Org repositories those reads
 * cover), and every other runtime reads `GITHUB_ADMIN_STATS_TOKEN` from the environment.
 *
 * STS counts the mints of the whole `web` workload against one hourly budget, whatever instance or
 * region asks, so the deployment shares one installation token through the Vercel Runtime Cache
 * and admits one minter at a time through Redis:
 *
 * 1. Instance memory, then the immutable entry the Redis pointer names; a miss spreads over a
 *    short jitter and re-reads.
 * 2. Still a miss: `SET claimKey <owner> NX EX 45` in the shared Redis admits exactly one owner.
 *    Redis holds no token: the claim names an owner, and `kilo:...:current` names an entry id. A
 *    won claim first re-reads the pointer: an owner that published and released just before left
 *    a token, and minting again would spend the budget for nothing.
 * 3. Only the owner calls STS. It writes the token to its own immutable Runtime Cache key
 *    (`token:<uuid>`, never overwritten) and, only when that write succeeds inside one end-to-end
 *    owner budget, advances the Redis pointer to that id. A write that lands after the budget
 *    creates an entry no pointer names, so it can never replace a newer token, whatever instance
 *    wrote it or how late it settled. Every other read polls the pointer with backoff and jitter.
 *    The ordered bounds: identity ≤ 10 s and the whole owner lifecycle ≤ 35 s < the 40 s wait <
 *    the 45 s claim.
 * 4. A refusal is a tombstone, never a delete: `refused:<sha256 of the token>` marks the exact
 *    token for an hour, every read treats a tombstoned entry as a miss and mints a replacement,
 *    and no instance ever deletes a shared entry. A late 401 for an older token therefore cannot
 *    remove a newer token another instance already published.
 *
 * When Redis is unconfigured or unavailable there is no second distributed lock: the instance
 * mints alone behind its own single flight, so no dual-lock overlap can exist during a recovery.
 * A claim whose `SET` response was lost is freed by the owner-checked Lua compare-and-delete.
 */
const RENEW_BEFORE_MS = 10 * 60 * 1000;
const MAX_TOKEN_AGE_MS = 45 * 60 * 1000;
/** The OIDC token and its exchange, bounded inside the owner's own budget. */
const IDENTITY_TIMEOUT_MS = 10 * 1000;
/** The whole owner lifecycle — pre-read, identity, STS, entry write, pointer — ends by this. */
const OWNER_BUDGET_MS = 35 * 1000;
/** A refused identity token is dropped inside this bound, so a slow cache never holds the mint. */
const INVALIDATE_TIMEOUT_MS = 5 * 1000;
/** One Redis command slower than this means Redis is unavailable: fail open. */
const REDIS_TIMEOUT_MS = 1 * 1000;
/** A shared entry write slower than this serves anyway; a late settlement publishes nothing. */
const PUBLISH_TIMEOUT_MS = 5 * 1000;

const CACHE_NAMESPACE = 'github-admin-stats-token';
/** The non-secret pointer to the newest entry; Redis holds an id and a time, never a token. */
const POINTER_KEY = `kilo:${CACHE_NAMESPACE}:current`;
/** The Redis claim key; Redis holds only the owner's random id, never a token. */
const REDIS_CLAIM_KEY = `kilo:${CACHE_NAMESPACE}:claim`;
const REFUSED_PREFIX = 'refused:';
/** A mint whose exact token was tombstoned while it ran is never published, served or remembered. */
const REFUSED_MINT_MESSAGE = 'The minted GitHub App installation token was already refused';

/** Deletes a claim only while it still holds this owner: a late owner cannot release another's. */
const RELEASE_CLAIM_SCRIPT = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
/** Advances the pointer only while its owner holds the claim and the publish is not older. */
const ADVANCE_POINTER_SCRIPT = `if redis.call('get', KEYS[2]) ~= ARGV[3] then return 0 end
local current = redis.call('get', KEYS[1])
if current then
  local currentAt = tonumber(string.match(current, '^(%d+):'))
  if currentAt and currentAt > tonumber(ARGV[2]) then return 0 end
end
redis.call('set', KEYS[1], ARGV[1], 'EX', ARGV[4])
return 1`;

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

const REFUSAL_SCHEMA = z.object({ refused: z.literal(true) });

/** The newest published entry: an id and its publish time, never a token. */
export type TokenPointer = { id: string; publishedAt: number };

/**
 * The non-secret pointer to the newest immutable token entry. Redis implements it; tests inject
 * another. `read` answers `undefined` when the store cannot answer at all, which tells the source
 * to fall back to its own single flight instead of coordinating.
 */
export type SharedPointer = {
  read(): Promise<TokenPointer | null | undefined>;
  /**
   * Points readers at `id` only while `owner` still holds the claim and the publish is not older,
   * under its own Redis deadline bounded by `timeoutMs`.
   */
  advance(
    id: string,
    publishedAt: number,
    ttlSeconds: number,
    owner: string,
    timeoutMs: number
  ): Promise<boolean>;
};

/** A claim attempt's answer: this read owns it, another does, or Redis cannot answer. */
export type ClaimAdmission = 'acquired' | 'held' | 'unavailable';

/**
 * The shared claim a single minter is admitted through. Redis (`SET NX EX` + a compare-and-delete
 * Lua script) is the only distributed implementation; tests inject another.
 */
export type ClaimLock = {
  acquire(key: string, owner: string, ttlSeconds: number): Promise<ClaimAdmission>;
  release(key: string, owner: string): Promise<void>;
  /** The claim's owner, `null` when it holds none, or `undefined` when Redis cannot answer. */
  owner(key: string): Promise<string | null | undefined>;
};

/** What an operation bounded by the Redis deadline answers when the deadline comes first. */
const LATE: unique symbol = Symbol('late');

/**
 * One Redis command under the Redis deadline; a slow or failing Redis is no Redis. A client that
 * arrives after the deadline never sees the command, so a late acquisition cannot submit a claim
 * the caller already gave up on; a command that lands after it hands its value to `settledLate`,
 * so a claim Redis did take is released instead of blocking every peer for its whole 45 s life.
 */
async function redisWithin<T>(
  operation: (redis: RedisClient) => Promise<T>,
  settledLate: (value: T) => void = () => {},
  timeoutMs: number = REDIS_TIMEOUT_MS
): Promise<T | typeof LATE> {
  let late = false;
  const deadline = Promise.withResolvers<typeof LATE>();
  const handle = setTimeout(
    () => {
      late = true;
      deadline.resolve(LATE);
    },
    Math.max(0, timeoutMs)
  );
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
 * owner's. Every command fails open after the Redis deadline, and Redis never holds a token.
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
    if (answer === LATE) {
      // The SET may have committed even though its response was lost: free our own claim at once.
      void redisClaimLock.release(key, owner);
      return 'unavailable';
    }
    return answer === 'OK' ? 'acquired' : 'held';
  },
  async release(key, owner) {
    await redisWithin(redis => redis.eval(RELEASE_CLAIM_SCRIPT, [key], [owner]));
  },
  async owner(key) {
    const answer = await redisWithin(redis => redis.get(key));
    if (answer === LATE) return undefined;
    return typeof answer === 'string' ? answer : null;
  },
};

/** The pointer a stored value names, or `null` when the value is missing or unreadable. */
function parsePointer(value: unknown): TokenPointer | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d+):([0-9a-f-]{36})$/.exec(value);
  if (match === null) return null;
  return { publishedAt: Number(match[1]), id: match[2] ?? '' };
}

/**
 * The deployment's pointer, stored in Redis next to the claim. The Lua advance is the only write:
 * it compares publish times, so a late writer can never point readers at an older token.
 */
export const redisPointer: SharedPointer = {
  async read() {
    const answer = await redisWithin(redis => redis.get(POINTER_KEY));
    if (answer === LATE) return undefined;
    return parsePointer(answer);
  },
  async advance(id, publishedAt, ttlSeconds, owner, timeoutMs) {
    const answer = await redisWithin(
      redis =>
        redis.eval(
          ADVANCE_POINTER_SCRIPT,
          [POINTER_KEY, REDIS_CLAIM_KEY],
          [`${publishedAt}:${id}`, String(publishedAt), owner, String(ttlSeconds)]
        ),
      undefined,
      timeoutMs
    );
    return answer !== LATE && Number(answer) === 1;
  },
};

/** Coordination timings and cache bounds; tests pass small values with an instant clock. */
type SharedInstallationTokenSettings = {
  /** A miss spreads over this jitter before the claim, so a cold wave does not all claim. */
  jitterMs: number;
  /** The first poll wait; each poll doubles it up to `pollMaxMs`. */
  pollIntervalMs: number;
  pollMaxMs: number;
  /** How long a read waits for the claim owner's token; longer than one owner's 35 s budget. */
  waitDeadlineMs: number;
  /** One Runtime Cache call slower than this fails open. */
  cacheTimeoutMs: number;
  /** How long a publish waits for the immutable entry write before serving without a pointer. */
  publishTimeoutMs: number;
  /** The whole owner lifecycle: pre-read, identity, STS, entry write and pointer advance. */
  ownerBudgetMs: number;
  /** The claim's life; longer than the wait deadline, so a live owner's claim never expires. */
  claimTtlSeconds: number;
  /** A refusal tombstone outlives every installation token GitHub can mint from it. */
  refusedTtlSeconds: number;
};

const DEFAULT_SETTINGS: SharedInstallationTokenSettings = {
  jitterMs: 250,
  pollIntervalMs: 50,
  pollMaxMs: 400,
  waitDeadlineMs: 40_000,
  cacheTimeoutMs: 1_000,
  publishTimeoutMs: PUBLISH_TIMEOUT_MS,
  ownerBudgetMs: OWNER_BUDGET_MS,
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
function tokenDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

type Claim =
  | { kind: 'owned'; owner: string; deadline: number }
  | { kind: 'published'; entry: CachedToken }
  | { kind: 'held' }
  | { kind: 'unavailable' };

/**
 * The installation token one deployment shares. Keep one per instance (module scope): its memory
 * holds finished tokens only, never a pending mint.
 */
export class SharedInstallationToken {
  private readonly cache: () => SharedCache;
  private readonly lock: ClaimLock;
  private readonly pointer: SharedPointer;
  private readonly mint: (budgetMs: number) => Promise<CachedToken>;
  private readonly settings: SharedInstallationTokenSettings;
  private readonly clock: Clock;
  /** Tokens this instance refused, so a late read cannot restore one before its tombstone lands. */
  private readonly refused = new Set<string>();
  private cached: CachedToken | null = null;
  private minting: Promise<string> | null = null;

  constructor(
    cache: () => SharedCache,
    options: {
      mint: (budgetMs: number) => Promise<CachedToken>;
      lock?: ClaimLock;
      pointer?: SharedPointer;
      settings?: Partial<SharedInstallationTokenSettings>;
      clock?: Clock;
    }
  ) {
    this.cache = cache;
    this.lock = options.lock ?? redisClaimLock;
    this.pointer = options.pointer ?? redisPointer;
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
   * The shared entries are never deleted, so a late refusal of an older token can never remove a
   * newer token another instance already published.
   */
  async evict(refusedToken: string): Promise<void> {
    if (this.cached !== null && this.cached.token === refusedToken) this.cached = null;
    if (this.refused.size >= 64) {
      const oldest = this.refused.values().next().value;
      if (oldest !== undefined) this.refused.delete(oldest);
    }
    this.refused.add(refusedToken);
    const key = `${REFUSED_PREFIX}${tokenDigest(refusedToken)}`;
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
    // A post-claim hit is served through the same tombstone check as a mint: the claim is already
    // released, so an eviction during that release still wins over the adopted entry.
    if (claim.kind === 'published') return await this.servePublished(claim.entry);
    if (claim.kind === 'unavailable') return await this.mintAlone();
    if (claim.kind === 'held') return await this.pollForShared(null, null);
    try {
      const entry = await this.mintAndPublish(claim.deadline, claim.owner);
      await this.releaseClaim(claim.owner);
      return await this.servePublished(entry);
    } catch (error) {
      if (error instanceof MintRateLimitedError) return await this.pollForShared(error, claim);
      await this.releaseClaim(claim.owner);
      throw error;
    }
  }

  /**
   * Wins the right to mint. Redis `SET NX EX` admits exactly one owner atomically; a won claim
   * starts the owner budget before its own pre-read, and re-reads the pointer first: an owner that
   * published and released just before left a token, and minting again would spend the budget for
   * a token that already exists.
   */
  private async claim(): Promise<Claim> {
    const owner = crypto.randomUUID();
    const admission = await this.lock.acquire(
      REDIS_CLAIM_KEY,
      owner,
      this.settings.claimTtlSeconds
    );
    if (admission === 'held') return { kind: 'held' };
    if (admission === 'unavailable') return { kind: 'unavailable' };
    const deadline = this.clock.now() + this.settings.ownerBudgetMs;
    const published = await this.readShared();
    if (published !== null) {
      // Another owner published between this read's miss and its claim: serve that token.
      await this.releaseClaim(owner);
      return { kind: 'published', entry: published };
    }
    return { kind: 'owned', owner, deadline };
  }

  /**
   * Frees a claim this instance won. The Redis release is a compare-and-delete, so a late owner
   * never frees another's.
   */
  private async releaseClaim(owner: string): Promise<void> {
    await this.lock.release(REDIS_CLAIM_KEY, owner);
  }

  /**
   * Waits for the claim holder to publish a token, or for the claim to disappear when its holder
   * failed, in which case one poller claims. A holder that answered 429 keeps its claim: a second
   * mint would spend the same hourly budget, so it polls like the rest until the deadline.
   * The wait deadline is shorter than the claim's life, so a live owner's claim is never taken,
   * and it is re-checked after every async step: no claim or mint starts past it. Any candidate
   * is served only after this read's claim is released.
   */
  private async pollForShared(
    limited: MintRateLimitedError | null,
    held: Extract<Claim, { kind: 'owned' }> | null
  ): Promise<string> {
    const deadline = this.clock.now() + this.settings.waitDeadlineMs;
    let wait = this.settings.pollIntervalMs;
    let claim = held;
    let found: CachedToken | null = null;
    /**
     * Mints this instance's own token when no claim can be had. A limit is recorded in `limited`,
     * so no later poll mints again; a recovered Redis can still publish a peer's token.
     */
    const mintOwn = async (): Promise<CachedToken | null> => {
      if (limited !== null) return null;
      try {
        return await this.mint(this.settings.ownerBudgetMs);
      } catch (error) {
        if (!(error instanceof MintRateLimitedError)) throw error;
        limited = error;
        return null;
      }
    };
    try {
      while (found === null && this.clock.now() < deadline) {
        const pause = Math.floor(wait / 2 + this.clock.random() * (wait / 2));
        await this.clock.sleep(Math.min(pause, Math.max(0, deadline - this.clock.now())));
        wait = Math.min(wait * 2, this.settings.pollMaxMs);
        // Waking at the deadline ends the wait: no takeover or mint starts past it.
        if (this.clock.now() >= deadline) break;

        const shared = await this.readShared();
        if (shared !== null) {
          found = shared;
          break;
        }
        if (claim !== null) continue;
        // A limited read only waits for an existing peer token: no owner read, claim or mint.
        if (limited !== null) continue;

        // The pointer read above was async: the deadline may have passed while it ran.
        if (this.clock.now() >= deadline) break;
        const holder = await this.lock.owner(REDIS_CLAIM_KEY);
        // The holder read was async: a deadline it crossed never starts a standalone mint.
        if (this.clock.now() >= deadline) break;
        if (holder === undefined) {
          // Redis stopped answering: mint alone instead of waiting for a pointer that cannot move.
          const own = await mintOwn();
          if (own === null) continue;
          found = own;
          break;
        }
        if (holder !== null) continue;

        const next = await this.claim();
        // A claim that crossed the deadline is abandoned before any mint starts.
        if (this.clock.now() >= deadline) {
          if (next.kind === 'owned') await this.releaseClaim(next.owner);
          break;
        }
        if (next.kind === 'published') {
          found = next.entry;
          break;
        }
        if (next.kind === 'unavailable') {
          const own = await mintOwn();
          if (own === null) continue;
          found = own;
          break;
        }
        if (next.kind !== 'owned') continue;
        claim = next;
        try {
          found = await this.mintAndPublish(next.deadline, next.owner);
          break;
        } catch (error) {
          if (!(error instanceof MintRateLimitedError)) throw error;
          limited ??= error;
        }
      }
    } finally {
      // The held claim is released before any candidate reaches memory or the caller.
      if (claim !== null) await this.releaseClaim(claim.owner);
    }
    if (found === null) {
      throw (
        limited ??
        new Error('No shared GitHub App installation token before the coordination deadline')
      );
    }
    return await this.servePublished(found);
  }

  /** No Redis is available: this instance mints alone and keeps the token in its own memory. */
  private async mintAlone(): Promise<string> {
    return await this.servePublished(await this.mint(this.settings.ownerBudgetMs));
  }

  /**
   * One owner lifecycle under the single end-to-end budget the claim started: the mint and the
   * entry write share it, and the pointer advance happens only while it has time left.
   */
  private async mintAndPublish(deadline: number, owner: string): Promise<CachedToken> {
    const entry = await this.mint(this.remaining(deadline));
    return await this.publish(entry, deadline, owner);
  }

  private remaining(deadline: number): number {
    return Math.max(0, deadline - this.clock.now());
  }

  /**
   * Publishes a freshly minted token before this instance serves it: the shared write has settled
   * (succeeded or failed open) before any caller can hold the token and report a 401 for it, and a
   * tombstone a peer wrote while that write ran is checked again. A refused token is never served
   * and never reaches memory; the caller serves it only after releasing the claim.
   */
  private async publish(entry: CachedToken, deadline: number, owner: string): Promise<CachedToken> {
    const before = this.remaining(deadline);
    if (
      before > 0 &&
      (await this.isRefused(entry.token, Math.min(this.settings.cacheTimeoutMs, before)))
    ) {
      throw new Error(REFUSED_MINT_MESSAGE);
    }
    await this.writeShared(entry, deadline, owner);
    const after = this.remaining(deadline);
    if (
      after > 0 &&
      (await this.isRefused(entry.token, Math.min(this.settings.cacheTimeoutMs, after)))
    ) {
      throw new Error(REFUSED_MINT_MESSAGE);
    }
    return entry;
  }

  /**
   * Writes the token to its own immutable key and points Redis at it, but only when that write
   * succeeds inside the owner's budget and only while this owner still holds the claim. A write
   * that lands later creates an entry no pointer names, so it can never replace a newer token on
   * any instance: there is nothing to reconcile.
   */
  private async writeShared(entry: CachedToken, deadline: number, owner: string): Promise<void> {
    const ttlSeconds = Math.ceil((entry.renewAtMs - this.clock.now()) / 1000);
    const budget = Math.min(this.settings.publishTimeoutMs, this.remaining(deadline));
    if (ttlSeconds <= 0 || budget <= 0) return;
    const id = crypto.randomUUID();
    const write = Promise.resolve()
      .then(() => this.cache().set(`token:${id}`, entry, { ttl: ttlSeconds }))
      .then(
        () => true,
        () => false
      );
    if (!(await this.writeWithin(write, budget))) return;
    const left = this.remaining(deadline);
    if (left <= 0) return;
    // The advance runs only while this owner still holds the claim, under the owner's time left.
    await this.pointer.advance(
      id,
      this.clock.now(),
      ttlSeconds,
      owner,
      Math.min(REDIS_TIMEOUT_MS, left)
    );
  }

  /** Waits for the immutable entry write at most `budgetMs`; a later settlement points nowhere. */
  private async writeWithin(write: Promise<boolean>, budgetMs: number): Promise<boolean> {
    const late = Promise.withResolvers<false>();
    const handle = setTimeout(() => late.resolve(false), Math.max(0, budgetMs));
    try {
      return await Promise.race([write, late.promise]);
    } finally {
      clearTimeout(handle);
    }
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

  /**
   * The shared token the Redis pointer names, unless it is missing, past its renewal point, or
   * tombstoned as refused. No pointer means no shared coordination at all.
   */
  private async readShared(): Promise<CachedToken | null> {
    const pointer = await this.pointer.read();
    if (pointer === undefined || pointer === null) return null;
    const parsed = CACHED_TOKEN_SCHEMA.safeParse(
      await this.cacheCall(cache => cache.get(`token:${pointer.id}`), null)
    );
    if (!parsed.success || this.clock.now() >= parsed.data.renewAtMs) return null;
    if (await this.isRefused(parsed.data.token)) return null;
    return parsed.data;
  }

  /** Whether this exact token was refused here or deployment-wide (a tombstone), bounded. */
  private async isRefused(
    token: string,
    timeoutMs: number = this.settings.cacheTimeoutMs
  ): Promise<boolean> {
    if (this.refused.has(token)) return true;
    const key = `${REFUSED_PREFIX}${tokenDigest(token)}`;
    return REFUSAL_SCHEMA.safeParse(await this.cacheCall(cache => cache.get(key), null, timeoutMs))
      .success;
  }

  /**
   * One Runtime Cache call under a short deadline. A cache that fails or answers late is the same
   * as no cache: the fallback goes on, and no cache error ever reaches a caller carrying a value.
   */
  private async cacheCall<T>(
    call: (cache: SharedCache) => Promise<T>,
    fallback: T,
    timeoutMs: number = this.settings.cacheTimeoutMs
  ): Promise<T> {
    const late = Promise.withResolvers<T>();
    const handle = setTimeout(() => late.resolve(fallback), Math.max(0, timeoutMs));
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

async function mintFromSts(budgetMs: number): Promise<CachedToken> {
  // One exchanged Vercel identity per instance, shared through the deployment's cache.
  identity ??= deploymentStsIdentity(STS_ISSUERS.production);
  const source = identity;
  // Identity and the STS call share the budget the owner passed; its entry write uses the rest.
  const deadline = Date.now() + Math.max(0, budgetMs);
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
  const issuer = productionStsIssuer();
  if (issuer === null) throw new Error('STS GitHub App token requires production STS_URL');
  const url = `${issuer.replace(/\/+$/, '')}${STS_GITHUB_APP_TOKEN_HTTP_PATH}`;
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
      // inside whatever is left of this owner's deadline instead of a fresh 5 s on top of it.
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

/**
 * Every runtime but a confirmed Vercel production deployment reads its own environment value: a
 * production deployment mints from STS and never falls back to a static token.
 */
function environmentToken(): string {
  const token = process.env.GITHUB_ADMIN_STATS_TOKEN?.trim();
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
        // The keys are digests or ids; the default 32-bit hash could let two share one.
        keyHashFunction: key => key,
      });
      return runtimeCache;
    },
    { mint: mintFromSts }
  );
  return source;
}

/**
 * The production STS issuer this deployment mints from. During the step-3 Vercel rolling
 * release the shared production env may still carry the pre-flip `STS_URL`; it maps to the
 * current primary. `null`: `STS_URL` names no known production issuer.
 */
function productionStsIssuer(): string | null {
  return STS_URL === STS_ISSUERS.production || STS_URL === PREVIOUS_PRODUCTION_STS_ISSUER
    ? STS_ISSUERS.production
    : null;
}

export async function getGitHubAdminStatsToken(): Promise<string> {
  if (!isConfirmedProductionRuntime()) return environmentToken();
  if (productionStsIssuer() === null) {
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
