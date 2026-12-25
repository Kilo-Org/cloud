/**
 * Decision D10 (design 4.4, Q49): Vercel instances share the exchanged STS token through the
 * Vercel Runtime Cache instead of each exchanging its own, because `https://oidc.vercel.com/~token`
 * answers 429 after about 100 exchanges per burst, refilling within about 65 seconds, for a whole
 * project or team (proof runs 1 to 3). Web APIs only, so the file runs unchanged in
 * any runtime; `vercelIdentity` uses it.
 *
 * One request:
 * 1. The key is the SHA-256 of an empty prefix line, the team issuer (`https://oidc.vercel.com/<owner>`),
 *    the base token's `owner_id`, `project_id`, `environment`, `custom_environment_id` and
 *    `deployment_id`, and the audience. Vercel renews the base token during a
 *    deployment's life, even mid-wave (proof run 2: two `iat` values 33 s apart on one
 *    deployment), so the key leaves the token itself out: every instance of a deployment shares
 *    one key per region and audience whichever base token it holds, and a cached token is used
 *    until its own `exp` minus 60 s even when a newer base token has arrived. A base token that is
 *    not a compact JWS, lacks one of those claims or a finite `exp`, or does not match a Vercel
 *    function base token's issuer (team or global), default audience and absent `act`, or does not
 *    match `expectedDeployment` (pinned from the running Vercel container's system environment
 *    variables), fails the request before touching memory, the cache or the exchange.
 * 2. A cached token is used only when it decodes to the same five claims, `aud` equal to the
 *    audience, `exp` equal to the entry's, and the issuer and `act` STS requires of an exchanged
 *    token (the team slug issuer of its `owner`, `act.aud` that team's default audience, nothing
 *    nested): code that can write the cache but holds another deployment's token cannot make this
 *    deployment present it. An exchanged token that fails the same check is never stored nor
 *    served. A forged or stale entry can still fail the caller's STS call (STS checks the
 *    signature); the caller then calls `invalidate`, which drops it from memory and the cache so
 *    the next request exchanges again (once per STS refusal). The entry holds the whole token
 *    under a key anyone can compute, so code that can use the same Runtime Cache partition can
 *    read and present it. Vercel separates `preview` and `production` only; a custom environment
 *    may share the preview partition, so it never uses the cache (step 2b).
 * 2a. When STS refuses a token this instance exchanged itself, `invalidate` writes a refusal
 *    marker for the deployment and audience that lives `refusedTtlSeconds` (the client's
 *    `DENIED_RECHECK_MS`, 60 s). While it lives no instance of the deployment drops a cached token
 *    STS refused, nor exchanges: each answers from its client's denied state. A deployment STS
 *    refuses outright (a policy naming the wrong project or environment) so costs at most one
 *    exchange per marker lifetime and region, not one per claim-marker lifetime.
 * 2b. A custom environment (a base token with `custom_environment_id`, or an `environment` other
 *    than `preview` and `production`) keeps its token in instance memory only: on a miss the
 *    request exchanges at once, with no cache read, jitter, claim or poll, and a 429 fails it; a
 *    refused token writes no refusal marker. That costs one exchange per instance per base-token
 *    renewal, for custom environments only. Encrypting its entries (AES-GCM under a key only that
 *    environment holds, the cache key as associated data) is the way to share them again later.
 *    A custom environment shares the project's ~100 exchanges/min budget with production, so its
 *    use must stay well below 100 exchanging instances per minute, or the encrypted shared
 *    entries must come first, before any custom-environment hot path adopts this client.
 * 3. Instance memory, then the shared cache: a hit is used. On a miss, a base token with under
 *    60 seconds left fails the request at once: no exchange, no waiting.
 * 4. Otherwise wait a random 0..`jitterMs` and read again, so a cold wave spreads out.
 * 5. Still a miss: claim the exchange. Write a claim marker unless one exists, wait `settleMs`, and
 *    read it back; only the request whose marker is still there exchanges (the Runtime Cache has no
 *    lock, so the last writer wins). A marker that does not read back at all means the cache keeps
 *    nothing (degraded mode); the request then exchanges, at most once per request, and a 429 in
 *    that mode fails it at once, because no other instance can share a token through the cache.
 *    With `claim: false` every request that reaches this step exchanges, at most once per request.
 * 6. The exchanger exchanges its own base token and stores `{ token, exp }` with a TTL until 60
 *    seconds before `exp`. The exchange keeps the base token's `exp`, so an early refresh could
 *    not get a later one; the next exchange happens on the first miss after that, with whatever
 *    newer base token the claim winner holds. The margin is checked again after the write and on
 *    every cache hit: a token whose margin the await consumed fails instead of going to STS.
 * 7. Every other request, and an exchanger that got 429, polls the shared cache with exponential
 *    backoff and jitter instead of exchanging again. The marker expires after `claimTtlSeconds`;
 *    a poller that then finds neither a token nor a marker claims again, so a lost exchanger or a
 *    429 costs one more exchange per marker lifetime, never a burst.
 * 8. No token by `deadlineMs`: the request fails, and the caller's STS call fails with it. Every
 *    cache call, wait and exchange ends at the deadline: one still running then is abandoned (the
 *    exchange is aborted). A token the exchange returned in time is handed out even when its cache
 *    write is cut short, at the deadline at the latest.
 *
 * Cache cost per request: a memory hit reads nothing; a cache hit is 1 read; a miss that reaches
 * the claim is 5 reads (read, read after jitter, claim check, token read, marker read-back) and
 * 1 write (the marker; for the exchanger 1 more read, the refusal marker, and 1 more write, the
 * token), then 2 concurrent reads per poll step (claim check and token read), plus 1 more read
 * after the token read when the claim sample is not a live marker (3 reads and 1 write in the
 * step where it claims again). `invalidate` adds 1 write for a token this instance exchanged, and
 * 1 or 2 reads and at most 1 delete for one it took from the cache. A custom environment (step
 * 2b) makes no cache call.
 */

import {
  VERCEL_DEFAULT_AUDIENCE_PREFIX,
  VERCEL_ISSUER_PREFIX,
  isVercelCustomEnvironment,
  isVercelExchangedFunctionToken,
} from '@kilocode/sts-contracts';
import { DENIED_RECHECK_MS } from '../client';

/** The part of `getCache()` from `@vercel/functions` this uses. */
export type SharedCache = {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown, options: { ttl: number }): Promise<void>;
  delete(key: string): Promise<void>;
};

/** One call to the exchange for the given base token and audience; `signal` aborts it. */
export type Exchange = (
  baseToken: string,
  audience: string,
  signal: AbortSignal
) => Promise<ExchangeAttempt>;

export type ExchangeAttempt =
  | { kind: 'token'; token: string }
  | { kind: 'rate_limited' }
  | { kind: 'failed'; detail: string; status?: number };

export type SharedTokenSettings = {
  jitterMs: number;
  claim: boolean;
  settleMs: number;
  claimTtlSeconds: number;
  pollStartMs: number;
  pollMaxMs: number;
  exchangeRetryMs: number;
  deadlineMs: number;
  /** Lifetime of the refusal marker (step 2a); equals the client's `DENIED_RECHECK_MS`. */
  refusedTtlSeconds: number;
};

export const DEFAULT_SETTINGS: SharedTokenSettings = {
  jitterMs: 500,
  claim: true,
  settleMs: 150,
  claimTtlSeconds: 10,
  pollStartMs: 50,
  pollMaxMs: 800,
  exchangeRetryMs: 20_000,
  deadlineMs: 20_000,
  refusedTtlSeconds: DENIED_RECHECK_MS / 1_000,
};

export type TokenSource = 'memory' | 'cache' | 'cache_after_jitter' | 'exchanged' | 'poll';

export type SharedTokenReport = {
  source: TokenSource | null;
  timeToTokenMs: number;
  /** Time spent in the jitter, the claim settle and the poll backoff. */
  waitedMs: number;
  exchangeAttempts: number;
  rateLimited: number;
  /** This request won a claim. */
  claimed: boolean;
  cacheReads: number;
  cacheReadMsMax: number;
  cacheWrites: number;
};

export type SharedTokenResult =
  | { status: 'ok'; token: string; exp: number; report: SharedTokenReport }
  | { status: 'failed'; detail: string; report: SharedTokenReport };

export type Clock = {
  now(): number;
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  random(): number;
};

/**
 * Deployment claims pinned from the running Vercel container's immutable system environment
 * variables (`VERCEL_DEPLOYMENT_ID`, `VERCEL_PROJECT_ID`, `VERCEL_TARGET_ENV`/`VERCEL_ENV`). Any
 * base or invalidated token whose claims differ is refused before reading or mutating cache state.
 */
export type ExpectedVercelDeployment = {
  deploymentId?: string;
  projectId?: string;
  environment?: string;
};

/** A token with less left is never handed out nor kept: the caller's STS call and the clock skew need it. */
const MIN_REMAINING_SECONDS = 60;

type Entry = { token: string; exp: number };

/** What an operation bounded by the deadline answers when the deadline comes first. */
const LATE: unique symbol = Symbol('late');

const SYSTEM_CLOCK: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
    return promise;
  },
  random: () => Math.random(),
};

const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  if (!BASE64URL_SEGMENT.test(segment)) return null;
  try {
    const decoded: unknown = JSON.parse(atob(segment.replaceAll('-', '+').replaceAll('_', '/')));
    return typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded)
      ? { ...decoded }
      : null;
  } catch {
    return null;
  }
}

/** A JWT's claims, decoded without verifying it; `null` when it is not a compact JWS. */
function claimsOf(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  if (
    header === undefined ||
    payload === undefined ||
    signature === undefined ||
    !BASE64URL_SEGMENT.test(signature)
  ) {
    return null;
  }
  if (decodeBase64UrlJson(header) === null) return null;
  return decodeBase64UrlJson(payload);
}

/** The base-token claims that stay the same across renewals within one deployment. */
const DEPLOYMENT_CLAIMS = [
  'owner_id',
  'project_id',
  'environment',
  'custom_environment_id',
  'deployment_id',
] as const;

/** Those claims as one string, or `null` when a required one is missing or not a string. */
function deploymentOf(claims: Record<string, unknown> | null): string | null {
  if (claims === null) return null;
  const parts: string[] = [];
  for (const name of DEPLOYMENT_CLAIMS) {
    const value = claims[name];
    if (value === undefined && name === 'custom_environment_id') parts.push('');
    else if (typeof value === 'string' && value !== '') parts.push(value);
    else return null;
  }
  return parts.join('\n');
}

const VERCEL_GLOBAL_ISSUER = 'https://oidc.vercel.com';

/**
 * The team-slug issuer (`https://oidc.vercel.com/<owner>`) expected after exchanging a Vercel
 * function's own OIDC base token, or `null` when the base token does not carry a valid Vercel
 * issuer (team or global mode), default team audience and absent `act`.
 */
function vercelBaseIssuerOf(claims: Record<string, unknown> | null): string | null {
  if (claims === null) return null;
  const owner = claims.owner;
  if (typeof owner !== 'string' || owner === '' || owner.includes('/')) return null;
  const expectedIssuer = `${VERCEL_ISSUER_PREFIX}${owner}`;
  if (claims.iss !== expectedIssuer && claims.iss !== VERCEL_GLOBAL_ISSUER) return null;
  if (claims.aud !== `${VERCEL_DEFAULT_AUDIENCE_PREFIX}${owner}`) return null;
  if (claims.act !== undefined) return null;
  return expectedIssuer;
}

function deploymentMismatchReason(
  claims: Record<string, unknown>,
  expected: ExpectedVercelDeployment | undefined
): string | null {
  if (expected === undefined) return null;
  if (expected.deploymentId !== undefined && claims.deployment_id !== expected.deploymentId) {
    return 'the base token deployment_id does not match this Vercel deployment';
  }
  if (expected.projectId !== undefined && claims.project_id !== expected.projectId) {
    return 'the base token project_id does not match this Vercel project';
  }
  if (expected.environment !== undefined && claims.environment !== expected.environment) {
    return 'the base token environment does not match this Vercel environment';
  }
  return null;
}

function asEntryFromClaims(
  token: string,
  claims: Record<string, unknown> | null,
  deployment: string,
  audience: string,
  expectedIssuer?: string
): Entry | null {
  if (claims === null || claims.aud !== audience) return null;
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) return null;
  if (deploymentOf(claims) !== deployment) return null;
  if (!isVercelExchangedFunctionToken(claims, expectedIssuer)) return null;
  return { token, exp: claims.exp };
}

function asEntry(
  value: unknown,
  deployment: string,
  audience: string,
  expectedIssuer?: string
): Entry | null {
  if (typeof value !== 'object' || value === null) return null;
  if (!('token' in value) || typeof value.token !== 'string') return null;
  if (!('exp' in value) || typeof value.exp !== 'number' || !Number.isFinite(value.exp)) {
    return null;
  }
  const claims = claimsOf(value.token);
  if (claims === null || claims.exp !== value.exp) return null;
  return asEntryFromClaims(value.token, claims, deployment, audience, expectedIssuer);
}

function isClaim(value: unknown): value is { owner: string; until?: unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'owner' in value &&
    typeof value.owner === 'string'
  );
}

function isRefused(value: unknown): value is { refused: true } {
  return (
    typeof value === 'object' && value !== null && 'refused' in value && value.refused === true
  );
}

/** Seconds to keep an exchanged token: until 60 seconds before `exp`; `null` when that has passed. */
export function cacheTtlSeconds(exp: number, nowSeconds: number): number | null {
  const left = exp - MIN_REMAINING_SECONDS - nowSeconds;
  return left > 0 ? left : null;
}

/** The deployment identity of a base or exchanged token: its five deployment claims as one string, or `null`. */
export function deploymentIdentityOf(token: string): string | null {
  return deploymentOf(claimsOf(token));
}

/** The `exp` claim of a JWT, read without verifying it (the token came from the exchange). */
export function expOf(token: string): number | null {
  const exp = claimsOf(token)?.exp;
  return typeof exp === 'number' && Number.isFinite(exp) ? exp : null;
}

async function cacheKey(issuer: string, deployment: string, audience: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`\n${issuer}\n${deployment}\n${audience}`)
  );
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0'));
  return `sts-exchange:${hex.join('')}`;
}

type BaseTokenIdentity = {
  claims: Record<string, unknown> | null;
  deployment: string | null;
  issuer: string | null;
  mismatch: string | null;
  memoryOnly: boolean;
};

const MEMO_MAX_ENTRIES = 256;
const MEMO_TTL_MS = 60_000;

/**
 * The exchanged-token source of one instance. Keep one per instance (module scope): its memory
 * holds finished tokens only; the one pending acquisition per deployment and audience is shared
 * between concurrent `get` callers and forgotten when it settles (see `pending`).
 */
export class SharedExchangedToken {
  /** `shared`: the token came from the Runtime Cache, not from this instance's own exchange. */
  private readonly memory = new Map<string, Entry & { untilMs: number; shared: boolean }>();
  /** A token this instance dropped, until its cache deletion settles; see `invalidate`. */
  private readonly dropped = new Map<string, { token: string; done: Promise<void> }>();
  private readonly cache: SharedCache;
  private readonly settings: SharedTokenSettings;
  private readonly clock: Clock;
  private readonly expectedDeployment: ExpectedVercelDeployment | undefined;

  constructor(
    cache: SharedCache,
    options: {
      settings?: Partial<SharedTokenSettings>;
      clock?: Clock;
      expectedDeployment?: ExpectedVercelDeployment;
    } = {}
  ) {
    this.cache = cache;
    this.settings = { ...DEFAULT_SETTINGS, ...options.settings };
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.expectedDeployment = options.expectedDeployment;
  }

  /** Shared tokens dropped on this instance; stops a delayed cache read from restoring one. */
  private readonly refusedTokens = new Set<string>();
  /**
   * The one acquisition in flight per deployment and audience on this instance. Concurrent cold
   * callers share it (one Runtime Cache wave, one exchange) instead of racing identical
   * exchanges; it clears when the acquisition settles, and `invalidate` drops it so a caller
   * after a refusal never joins an acquisition started before that refusal.
   */
  private readonly pending = new Map<string, Promise<SharedTokenResult>>();
  /** Per-key invalidation epoch; a cache read started before a drop never restores an old token. */
  private readonly keyVersion = new Map<string, number>();
  /** Decoded base-token identity per token string, bounded and TTL-expiring. */
  private readonly baseTokenMemo = new Map<string, { value: BaseTokenIdentity; untilMs: number }>();
  /** Hashed Runtime Cache key per plain deployment/audience key, bounded and TTL-expiring. */
  private readonly cacheKeyMemo = new Map<string, { key: string; untilMs: number }>();

  private baseIdentity(baseToken: string): BaseTokenIdentity {
    const now = this.clock.now();
    const cached = this.baseTokenMemo.get(baseToken);
    if (cached !== undefined) {
      if (cached.untilMs > now) return cached.value;
      this.baseTokenMemo.delete(baseToken);
    }
    const claims = claimsOf(baseToken);
    const deployment = deploymentOf(claims);
    const issuer = vercelBaseIssuerOf(claims);
    const mismatch =
      claims === null ? null : deploymentMismatchReason(claims, this.expectedDeployment);
    const value: BaseTokenIdentity = {
      claims,
      deployment,
      issuer,
      mismatch,
      memoryOnly: claims !== null && isVercelCustomEnvironment(claims),
    };
    if (deployment !== null && issuer !== null && mismatch === null) {
      this.evictExpired(this.baseTokenMemo, now);
      if (this.baseTokenMemo.size >= MEMO_MAX_ENTRIES) {
        const oldest = this.baseTokenMemo.keys().next().value;
        if (oldest !== undefined) this.baseTokenMemo.delete(oldest);
      }
      this.baseTokenMemo.set(baseToken, { value, untilMs: now + MEMO_TTL_MS });
    }
    return value;
  }

  private async cacheKeyFor(issuer: string, deployment: string, audience: string): Promise<string> {
    const plainKey = `${issuer}\n${deployment}\n${audience}`;
    const now = this.clock.now();
    const cached = this.cacheKeyMemo.get(plainKey);
    if (cached !== undefined) {
      if (cached.untilMs > now) return cached.key;
      this.cacheKeyMemo.delete(plainKey);
    }
    const key = await cacheKey(issuer, deployment, audience);
    const after = this.clock.now();
    this.evictExpired(this.cacheKeyMemo, after);
    if (this.cacheKeyMemo.size >= MEMO_MAX_ENTRIES) {
      const oldest = this.cacheKeyMemo.keys().next().value;
      if (oldest !== undefined) this.cacheKeyMemo.delete(oldest);
    }
    this.cacheKeyMemo.set(plainKey, { key, untilMs: after + MEMO_TTL_MS });
    return key;
  }

  private evictExpired<T extends { untilMs: number }>(map: Map<string, T>, now: number): void {
    for (const [key, value] of map) if (value.untilMs <= now) map.delete(key);
  }

  private memoryHit(entry: Entry): SharedTokenResult {
    return {
      status: 'ok',
      token: entry.token,
      exp: entry.exp,
      report: {
        source: 'memory',
        timeToTokenMs: 0,
        waitedMs: 0,
        exchangeAttempts: 0,
        rateLimited: 0,
        claimed: false,
        cacheReads: 0,
        cacheReadMsMax: 0,
        cacheWrites: 0,
      },
    };
  }

  private remember(key: string, entry: Entry, shared: boolean): void {
    if (this.refusedTokens.has(entry.token)) return;
    const now = this.clock.now();
    for (const [stored, value] of this.memory) {
      if (value.untilMs <= now) this.memory.delete(stored);
    }
    if (this.dropped.get(key)?.token !== entry.token) this.dropped.delete(key);
    // The same absolute deadline `cacheTtlSeconds` counts to, so the memory copy and the cache
    // entry stop serving together instead of up to 999 ms later.
    this.memory.set(key, {
      ...entry,
      untilMs: (entry.exp - MIN_REMAINING_SECONDS) * 1000,
      shared,
    });
  }

  private async readRefusedMarker(key: string): Promise<boolean> {
    const bound = Promise.withResolvers<null>();
    const timer = setTimeout(() => bound.resolve(null), this.settings.deadlineMs);
    const lookup = this.cache.get(`${key}:refused`).catch(() => null);
    try {
      return isRefused(await Promise.race([lookup, bound.promise]));
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Called after STS refused `token` (`identity_rejected`). A token this instance took from the
   * Runtime Cache is dropped from memory and, if the cache still holds it, from the cache, and
   * `true` returned, so the next `get` reads or exchanges a fresh one; unless a refusal marker
   * lives (step 2a): then it is kept and `false` returned. A token another request already
   * dropped and replaced is `true` returned for, so the caller asks once more for its
   * replacement, unless a refusal marker lives. A token this instance exchanged itself is kept
   * and `false` returned, and the refusal marker written: Vercel issued it for this deployment,
   * so exchanging again would get the same refusal and spend the project's exchange budget,
   * which previews share with production. A custom environment's token (step 2b) is kept the
   * same way, with no marker: it never touches the cache.
   */
  async invalidate(token: string): Promise<boolean> {
    const claims = claimsOf(token);
    const deployment = deploymentOf(claims);
    const audience = claims?.aud;
    const issuer =
      claims !== null &&
      typeof claims.iss === 'string' &&
      isVercelExchangedFunctionToken(claims, claims.iss)
        ? claims.iss
        : null;
    if (deployment === null || typeof audience !== 'string' || issuer === null) return false;
    if (claims === null || deploymentMismatchReason(claims, this.expectedDeployment) !== null) {
      return false;
    }
    const plainKey = `${issuer}\n${deployment}\n${audience}`;
    const memoryOnly = claims !== null && isVercelCustomEnvironment(claims);
    this.cacheKeyMemo.delete(plainKey);
    this.baseTokenMemo.clear();
    // A caller after this refusal must not join an acquisition started before it: delete before
    // the `cacheKey` await opens a microtask window for a concurrent `get`.
    this.pending.delete(plainKey);
    let cacheKeyName: string | undefined;
    const getKey = async (): Promise<string> =>
      (cacheKeyName ??= await cacheKey(issuer, deployment, audience));
    const remembered = this.memory.get(plainKey);
    if (remembered === undefined) {
      // Another request already dropped this token and is deleting its cache entry. Its caller
      // must ask again once that settles, so it never reads the dropped token from the cache.
      const dropped = this.dropped.get(plainKey);
      if (dropped?.token === token) {
        await dropped.done;
      } else if (!this.refusedTokens.has(token)) {
        // Not a token this instance dropped: nothing to answer for.
        return false;
      }
      if (memoryOnly) return true;
      return !(await this.readRefusedMarker(await getKey()));
    }
    if (remembered.token !== token) {
      // A concurrent request dropped the refused token first and this instance holds its
      // replacement: the caller may ask once more for that one, unless STS refuses this
      // deployment's freshly exchanged tokens (a live refusal marker, step 2a).
      if (memoryOnly) return true;
      return !(await this.readRefusedMarker(await getKey()));
    }
    if (memoryOnly) return false;
    // A cache that fails keeps no marker and no deletion; this instance still exchanges no more.
    if (!remembered.shared) {
      const key = await getKey();
      await this.cache
        .set(`${key}:refused`, { refused: true }, { ttl: this.settings.refusedTtlSeconds })
        .catch(() => undefined);
      return false;
    }
    const key = await getKey();
    if (await this.readRefusedMarker(key)) return false;
    // Another request may have dropped this token first and installed its replacement while the
    // refusal lookup ran: never delete a token this call did not refuse. When that request is
    // still deleting the cache entry, answer only once it settles, so the caller's retry cannot
    // read the dropped token from the cache.
    if (this.memory.get(plainKey)?.token !== token) {
      const dropped = this.dropped.get(plainKey);
      if (dropped?.token === token) await dropped.done;
      return !(await this.readRefusedMarker(key));
    }
    if (this.refusedTokens.size >= 64) {
      const oldest = this.refusedTokens.values().next().value;
      if (oldest !== undefined) this.refusedTokens.delete(oldest);
    }
    this.refusedTokens.add(token);
    this.keyVersion.set(plainKey, (this.keyVersion.get(plainKey) ?? 0) + 1);
    const deleted = Promise.withResolvers<void>();
    this.dropped.set(plainKey, { token, done: deleted.promise });
    this.memory.delete(plainKey);
    let timedOut = false;
    const bound = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      timedOut = true;
      bound.resolve();
    }, this.settings.deadlineMs);
    const deleteWork = (async () => {
      const current = asEntry(await this.cache.get(key), deployment, audience, issuer);
      if (!timedOut && current?.token === token) {
        await this.cache.delete(key);
      }
    })();
    void deleteWork.catch(() => undefined);
    try {
      await Promise.race([deleteWork, bound.promise]);
    } catch {
      // A cache that fails keeps the entry until its TTL; this instance no longer serves it.
    } finally {
      clearTimeout(timer);
      if (this.dropped.get(plainKey)?.token === token) this.dropped.delete(plainKey);
      deleted.resolve();
    }
    return true;
  }

  /**
   * A read-only readiness probe: whether this instance holds an exchanged token for `audience`
   * in memory or the shared cache, without exchanging, claiming, jittering or polling. It never
   * joins a pending acquisition, so a first mint keeps its jitter decision. A token the cache
   * holds is remembered, as a `get` cache hit remembers it; a dropped or refused one never
   * counts, and a cache read past the deadline counts as not held.
   */
  async peek(baseToken: string, audience: string): Promise<boolean> {
    const { claims, deployment, issuer, mismatch, memoryOnly } = this.baseIdentity(baseToken);
    if (
      claims === null ||
      deployment === null ||
      issuer === null ||
      mismatch !== null ||
      typeof claims.exp !== 'number' ||
      !Number.isFinite(claims.exp)
    ) {
      return false;
    }
    const plainKey = `${issuer}\n${deployment}\n${audience}`;
    const remembered = this.memory.get(plainKey);
    if (
      remembered !== undefined &&
      remembered.untilMs > this.clock.now() &&
      !this.refusedTokens.has(remembered.token) &&
      this.dropped.get(plainKey)?.token !== remembered.token
    ) {
      return true;
    }
    if (memoryOnly || this.dropped.has(plainKey)) return false;
    const key = await this.cacheKeyFor(issuer, deployment, audience);
    const version = this.keyVersion.get(plainKey) ?? 0;
    const bound = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => bound.resolve(null), this.settings.deadlineMs);
    let value: unknown;
    try {
      value = await Promise.race([this.cache.get(key).catch(() => null), bound.promise]);
    } finally {
      clearTimeout(timer);
    }
    if ((this.keyVersion.get(plainKey) ?? 0) !== version) return false;
    const entry = asEntry(value, deployment, audience, issuer);
    const expSeconds = Math.floor(this.clock.now() / 1000);
    if (entry === null || entry.exp - MIN_REMAINING_SECONDS <= expSeconds) return false;
    if (this.refusedTokens.has(entry.token) || entry.token === this.dropped.get(plainKey)?.token) {
      return false;
    }
    // A concurrent acquire() may have installed its own freshly exchanged token (`shared: false`)
    // while this probe read the cache: keep that provenance intact.
    const current = this.memory.get(plainKey);
    if (
      current !== undefined &&
      current.untilMs > this.clock.now() &&
      !this.refusedTokens.has(current.token) &&
      this.dropped.get(plainKey)?.token !== current.token
    ) {
      return true;
    }
    this.remember(plainKey, entry, true);
    return true;
  }

  /**
   * The exchanged token for `audience`, coalescing concurrent cold callers of this instance on
   * one acquisition per deployment and audience (see `pending`). A base token with no deployment
   * identity cannot key the map, so it goes straight to the acquisition, which refuses it.
   */
  get(baseToken: string, audience: string, exchange: Exchange): Promise<SharedTokenResult> {
    const { claims, deployment, issuer, mismatch } = this.baseIdentity(baseToken);
    if (
      claims === null ||
      deployment === null ||
      issuer === null ||
      mismatch !== null ||
      typeof claims.exp !== 'number' ||
      !Number.isFinite(claims.exp)
    ) {
      return this.acquire(baseToken, audience, exchange);
    }
    const key = `${issuer}\n${deployment}\n${audience}`;
    const running = this.pending.get(key);
    if (running !== undefined) return running;
    const remembered = this.memory.get(key);
    if (
      remembered !== undefined &&
      remembered.untilMs > this.clock.now() &&
      !this.refusedTokens.has(remembered.token) &&
      this.dropped.get(key)?.token !== remembered.token
    ) {
      return Promise.resolve(this.memoryHit(remembered));
    }
    const acquisition = this.acquire(baseToken, audience, exchange).finally(() => {
      if (this.pending.get(key) === acquisition) this.pending.delete(key);
    });
    this.pending.set(key, acquisition);
    return acquisition;
  }

  private async acquire(
    baseToken: string,
    audience: string,
    exchange: Exchange
  ): Promise<SharedTokenResult> {
    const settings = this.settings;
    const { cache, clock } = this;
    const started = clock.now();
    const deadline = started + settings.deadlineMs;
    const nowSeconds = () => Math.floor(clock.now() / 1000);
    const report: SharedTokenReport = {
      source: null,
      timeToTokenMs: 0,
      waitedMs: 0,
      exchangeAttempts: 0,
      rateLimited: 0,
      claimed: false,
      cacheReads: 0,
      cacheReadMsMax: 0,
      cacheWrites: 0,
    };
    const finish = (source: TokenSource, entry: Entry): SharedTokenResult => {
      report.source = source;
      report.timeToTokenMs = clock.now() - started;
      return { status: 'ok', token: entry.token, exp: entry.exp, report };
    };
    const fail = (detail: string): SharedTokenResult => {
      report.timeToTokenMs = clock.now() - started;
      return { status: 'failed', detail, report };
    };
    // Runs `operation` until the deadline. When the deadline comes first it answers `LATE` and
    // aborts the operation's signal; a cache call that ignores the signal is abandoned.
    const beforeDeadline = async <T>(
      operation: (signal: AbortSignal) => Promise<T>
    ): Promise<T | typeof LATE> => {
      const left = deadline - clock.now();
      if (left <= 0) return LATE;
      const settled = new AbortController();
      try {
        return await Promise.race([
          operation(settled.signal),
          clock.sleep(left, settled.signal).then((): typeof LATE => LATE),
        ]);
      } finally {
        settled.abort();
      }
    };
    const wait = async (ms: number): Promise<void> => {
      const capped = Math.max(0, Math.min(ms, deadline - clock.now()));
      await clock.sleep(capped);
      report.waitedMs += capped;
    };
    // A cache that throws counts as a miss; one that cannot write leaves the token in memory only.
    // A read the deadline cuts short is a miss too. `cancel` abandons a read whose result is no
    // longer needed: its deadline timer is aborted and it never mutates the report afterwards.
    const startRead = (cacheKeyName: string): { result: Promise<unknown>; cancel: () => void } => {
      if (clock.now() >= deadline) return { result: Promise.resolve(null), cancel: () => {} };
      const readStarted = clock.now();
      report.cacheReads += 1;
      const settled = new AbortController();
      let abandoned = false;
      const left = deadline - clock.now();
      const result = (async () => {
        if (left <= 0) return null;
        try {
          const value = await Promise.race([
            (async () => await cache.get(cacheKeyName))(),
            clock.sleep(left, settled.signal).then((): typeof LATE => LATE),
          ]);
          return value === LATE ? null : value;
        } catch {
          return null;
        } finally {
          settled.abort();
        }
      })().finally(() => {
        if (!abandoned) {
          report.cacheReadMsMax = Math.max(report.cacheReadMsMax, clock.now() - readStarted);
        }
      });
      return {
        result,
        cancel: () => {
          abandoned = true;
          settled.abort();
        },
      };
    };
    const read = (cacheKeyName: string): Promise<unknown> => startRead(cacheKeyName).result;
    const write = async (key: string, value: unknown, ttl: number): Promise<void> => {
      if (clock.now() >= deadline) return;
      report.cacheWrites += 1;
      try {
        await beforeDeadline(async () => await cache.set(key, value, { ttl }));
      } catch {
        // Polling requests then wait for the next claim; this request still has its token.
      }
    };

    const {
      claims: baseClaims,
      deployment,
      issuer: baseIssuer,
      mismatch,
      memoryOnly,
    } = this.baseIdentity(baseToken);
    if (baseClaims === null || deployment === null) {
      return fail('the base token lacks a deployment claim');
    }
    if (baseIssuer === null) {
      return fail('the base token is not a Vercel function token');
    }
    if (mismatch !== null) {
      return fail(mismatch);
    }
    const baseExp = baseClaims.exp;
    if (typeof baseExp !== 'number' || !Number.isFinite(baseExp)) {
      return fail('the base token has no exp');
    }
    const plainKey = `${baseIssuer}\n${deployment}\n${audience}`;
    const isRefusedValue = (token: string): boolean =>
      this.refusedTokens.has(token) || token === this.dropped.get(plainKey)?.token;

    const remembered = this.memory.get(plainKey);
    if (remembered !== undefined && remembered.untilMs > clock.now()) {
      return finish('memory', remembered);
    }
    // Check epoch and refused status synchronously with no await before returning the token.
    const keep = (
      source: TokenSource,
      found: { entry: Entry; version: number } | null
    ): SharedTokenResult | null => {
      if (found === null) return null;
      if (
        (this.keyVersion.get(plainKey) ?? 0) !== found.version ||
        isRefusedValue(found.entry.token)
      ) {
        return null;
      }
      // The margin is recomputed at the answer: a read that settled slowly can leave a cached
      // token inside the 60 s STS refuses, and that is a miss, not a token to present.
      const ttl = cacheTtlSeconds(found.entry.exp, nowSeconds());
      if (ttl === null) return null;
      this.remember(plainKey, found.entry, true);
      return finish(source, found.entry);
    };
    // A token this request exchanged: checked like a cached one, then kept in memory and, unless
    // memory-only, in the cache.
    const adopt = async (token: string): Promise<SharedTokenResult> => {
      const tokenClaims = claimsOf(token);
      const exp = tokenClaims?.exp;
      if (typeof exp !== 'number') {
        return fail('the exchanged token is not one STS accepts for this deployment and audience');
      }
      const exchanged = asEntryFromClaims(token, tokenClaims, deployment, audience, baseIssuer);
      if (exchanged === null) {
        return fail('the exchanged token is not one STS accepts for this deployment and audience');
      }
      if (isRefusedValue(exchanged.token)) {
        return fail('the exchanged token was already refused by STS');
      }
      const ttl = cacheTtlSeconds(exchanged.exp, nowSeconds());
      if (ttl === null) return fail('the exchanged token expires within 60 seconds');
      this.remember(plainKey, exchanged, false);
      // The write ends at the deadline at the latest; the token in hand is valid either way.
      if (!memoryOnly) {
        await write(await this.cacheKeyFor(baseIssuer, deployment, audience), exchanged, ttl);
      }
      // The awaited write may have consumed the last of the margin: answer a retryable identity
      // failure instead of presenting an attestation STS refuses, and drop the memory copy too, so
      // a read inside the final second before its deadline cannot serve it.
      if (cacheTtlSeconds(exchanged.exp, nowSeconds()) === null) {
        if (this.memory.get(plainKey)?.token === exchanged.token) this.memory.delete(plainKey);
        return fail('the exchanged token expires within 60 seconds');
      }
      return finish('exchanged', exchanged);
    };
    const dropped = memoryOnly ? undefined : this.dropped.get(plainKey);
    if (dropped !== undefined) {
      const settled = await beforeDeadline(async () => {
        await dropped.done;
        return true;
      });
      if (settled === LATE) return fail('no token before the deadline');
      const afterDrop = this.memory.get(plainKey);
      if (afterDrop !== undefined && afterDrop.untilMs > clock.now()) {
        return finish('memory', afterDrop);
      }
    }
    let kept: SharedTokenResult | null = null;
    if (!memoryOnly) {
      const key = await this.cacheKeyFor(baseIssuer, deployment, audience);
      const readShared = async (): Promise<{ entry: Entry; version: number } | null> => {
        const version = this.keyVersion.get(plainKey) ?? 0;
        const entry = asEntry(await read(key), deployment, audience, baseIssuer);
        if (entry === null || entry.exp - MIN_REMAINING_SECONDS <= nowSeconds()) return null;
        return { entry, version };
      };
      const sharedFromValue = (
        value: unknown,
        version: number
      ): { entry: Entry; version: number } | null => {
        const entry = asEntry(value, deployment, audience, baseIssuer);
        if (entry === null || entry.exp - MIN_REMAINING_SECONDS <= nowSeconds()) return null;
        return { entry, version };
      };
      kept = keep('cache', await readShared());
      if (kept !== null) return kept;
      if (baseExp - MIN_REMAINING_SECONDS <= nowSeconds()) {
        return fail('the base token expires within 60 seconds');
      }
      await wait(Math.floor(clock.random() * settings.jitterMs));
      kept = keep('cache_after_jitter', await readShared());
      if (kept !== null) return kept;

      const claimKey = `${key}:claim`;
      const refusedKey = `${key}:refused`;
      let nextExchangeAt = clock.now();
      let markerMissing = false;
      let prefetchedClaim: { present: boolean; value: unknown; fresh: boolean } = {
        present: false,
        value: null,
        fresh: false,
      };
      let owner: string | null = null;
      const ownOwner = (): string => (owner ??= crypto.randomUUID());
      // A claim marker carries the time it expires: a prefetched sample that still lives cannot be
      // overwritten, while one whose lifetime elapsed is re-read before any decision.
      const isLiveClaimSnapshot = (value: unknown): boolean => {
        if (!isClaim(value)) return false;
        return typeof value.until === 'number' && value.until > clock.now();
      };
      const takeClaim = async (): Promise<unknown> => {
        if (prefetchedClaim.present) {
          const { value, fresh } = prefetchedClaim;
          prefetchedClaim = { present: false, value: null, fresh: false };
          if (fresh || isLiveClaimSnapshot(value)) return value;
          return await read(claimKey);
        }
        return await read(claimKey);
      };
      const pollStep = async (): Promise<{
        kept: SharedTokenResult | null;
        claim?: unknown;
        claimFresh?: boolean;
      }> => {
        if (!settings.claim) {
          return { kept: keep('poll', await readShared()) };
        }
        const version = this.keyVersion.get(plainKey) ?? 0;
        const tokenRead = startRead(key);
        const claimRead = startRead(claimKey);
        const value = await tokenRead.result;
        const found = sharedFromValue(value, version);
        const result = found === null ? null : keep('poll', found);
        if (result !== null) {
          claimRead.cancel();
          return { kept: result };
        }
        // Only a still-live marker can be trusted from the overlapping sample: absence, an
        // expired marker, or anything else is re-read after the token read before it decides.
        const sample = await claimRead.result;
        if (isLiveClaimSnapshot(sample)) return { kept: null, claim: sample, claimFresh: false };
        return { kept: null, claim: await read(claimKey), claimFresh: true };
      };
      const mayExchange = async (): Promise<SharedTokenResult | boolean> => {
        if (!settings.claim) return clock.now() >= nextExchangeAt;
        // A marker, this request's own after a 429 included, means someone holds the claim.
        if (isClaim(await takeClaim())) return false;
        const own = ownOwner();
        await write(
          claimKey,
          { owner: own, until: clock.now() + settings.claimTtlSeconds * 1000 },
          settings.claimTtlSeconds
        );
        await wait(settings.settleMs);
        // Read the token first: one that landed during the settle window returns now instead of
        // sleeping a poll backoff and exchanging again. The marker is read after it, so a slow
        // token read cannot leave the ownership decision on a marker another instance overwrote.
        const version = this.keyVersion.get(plainKey) ?? 0;
        const value = await startRead(key).result;
        const found = sharedFromValue(value, version);
        if (found !== null) {
          const result = keep('poll', found);
          if (result !== null) return result;
        }
        const marker = await read(claimKey);
        markerMissing = marker === null;
        if (markerMissing) return clock.now() >= nextExchangeAt;
        report.claimed ||= isClaim(marker) && marker.owner === own;
        return isClaim(marker) && marker.owner === own;
      };

      let pollMs = settings.pollStartMs;
      while (clock.now() < deadline) {
        const decision = await mayExchange();
        if (typeof decision !== 'boolean') return decision;
        if (decision && clock.now() < deadline) {
          // Step 2a: no exchange while STS refuses this deployment's freshly exchanged token.
          if (isRefused(await read(refusedKey))) {
            return fail('STS refused a token freshly exchanged for this deployment and audience');
          }
          report.exchangeAttempts += 1;
          nextExchangeAt = clock.now() + settings.exchangeRetryMs;
          const attempt = await beforeDeadline(
            async signal => await exchange(baseToken, audience, signal)
          );
          if (attempt === LATE) break;
          if (attempt.kind === 'failed') return fail(attempt.detail);
          if (attempt.kind === 'rate_limited') {
            report.rateLimited += 1;
            // Degraded mode: the cache keeps nothing, so polling it cannot bring a token.
            if (markerMissing) {
              return fail('the exchange answered 429 and the shared cache keeps nothing');
            }
          } else {
            return await adopt(attempt.token);
          }
        }
        await wait(Math.floor(pollMs / 2 + clock.random() * (pollMs / 2)));
        pollMs = Math.min(pollMs * 2, settings.pollMaxMs);
        const step = await pollStep();
        if (step.kept !== null) return step.kept;
        if (settings.claim) {
          prefetchedClaim = {
            present: true,
            value: step.claim,
            fresh: step.claimFresh ?? false,
          };
        }
      }
      return fail('no token before the deadline');
    }
    if (baseExp - MIN_REMAINING_SECONDS <= nowSeconds()) {
      return fail('the base token expires within 60 seconds');
    }
    report.exchangeAttempts += 1;
    const attempt = await beforeDeadline(
      async signal => await exchange(baseToken, audience, signal)
    );
    if (attempt === LATE) return fail('no token before the deadline');
    if (attempt.kind === 'failed') return fail(attempt.detail);
    if (attempt.kind === 'rate_limited') {
      report.rateLimited += 1;
      return fail('the exchange answered 429 and a custom environment shares no token');
    }
    return await adopt(attempt.token);
  }
}
