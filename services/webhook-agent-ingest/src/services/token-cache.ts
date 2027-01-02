import type { TriggerConfig } from '../dos/TriggerDO';
import { logger } from '../util/logger';
import { getTokenMintingService } from './token-minting-service';

// Token cache TTL: 30 minutes. Token validity is 1 hour, so 30 min gives safety margin.
const TOKEN_CACHE_TTL_SECONDS = 30 * 60;
// Per-isolate cache is intentionally short-lived so a revoked token is re-read from KV soon.
const LOCAL_CACHE_TTL_MS = 60_000;
const LOCAL_CACHE_MAX_ENTRIES = 512;

/** The invocation's keep-alive: background token cache writes run under it. */
export type WaitUntilContext = { waitUntil(promise: Promise<unknown>): void };

type LocalCacheEntry = {
  token: string;
  expiresAt: number;
};

type CacheState = {
  entries: Map<string, LocalCacheEntry>;
  mostRecentKey: string | null;
  lookupFlights: Map<string, Promise<string | null>>;
  mintFlights: Map<string, Promise<{ token: string; cached: false }>>;
  evictions: Map<string, Promise<void>>;
  generations: Map<string, number>;
  pendingOps: Map<string, number>;
};

const cacheStates = new WeakMap<object, CacheState>();

function getCacheState(env: Env): CacheState {
  const binding = env.WEBHOOK_TOKEN_CACHE;
  let state = cacheStates.get(binding);
  if (!state) {
    state = {
      entries: new Map(),
      mostRecentKey: null,
      lookupFlights: new Map(),
      mintFlights: new Map(),
      evictions: new Map(),
      generations: new Map(),
      pendingOps: new Map(),
    };
    cacheStates.set(binding, state);
  }
  return state;
}

function tokenCacheKey(triggerConfig: TriggerConfig): string | null {
  if (triggerConfig.executionUserId != null) return null;
  const principal = triggerConfig.userId ?? triggerConfig.orgId;
  if (!principal) return null;
  return principal;
}

function kvTokenKey(cacheKey: string): string {
  return `webhook-token:modern:${cacheKey}`;
}

function beginOp(state: CacheState, key: string): number {
  const generation = state.generations.get(key) ?? 0;
  state.pendingOps.set(key, (state.pendingOps.get(key) ?? 0) + 1);
  return generation;
}

function endOp(state: CacheState, key: string): void {
  const pending = (state.pendingOps.get(key) ?? 1) - 1;
  if (pending <= 0) {
    state.pendingOps.delete(key);
    state.generations.delete(key);
  } else {
    state.pendingOps.set(key, pending);
  }
}

function isCurrentGeneration(state: CacheState, key: string, generation: number): boolean {
  return (state.generations.get(key) ?? 0) === generation;
}

function storeLocalToken(
  state: CacheState,
  key: string,
  token: string,
  startedAt: number,
  generation: number
): void {
  if (!isCurrentGeneration(state, key, generation)) return;
  const expiresAt = startedAt + LOCAL_CACHE_TTL_MS;
  if (expiresAt <= Date.now()) return;

  state.entries.delete(key);
  state.entries.set(key, { token, expiresAt });
  state.mostRecentKey = key;
  while (state.entries.size > LOCAL_CACHE_MAX_ENTRIES) {
    const oldestKey = state.entries.keys().next().value;
    if (oldestKey === undefined) break;
    state.entries.delete(oldestKey);
  }
}

function readLocalToken(state: CacheState, key: string): string | null {
  const entry = state.entries.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    state.entries.delete(key);
    if (state.mostRecentKey === key) state.mostRecentKey = null;
    return null;
  }
  // Promote the entry to most-recently-used unless it already is.
  if (state.mostRecentKey !== key) {
    state.entries.delete(key);
    state.entries.set(key, entry);
    state.mostRecentKey = key;
  }
  return entry.token;
}

function singleflight<T>(
  flights: Map<string, Promise<T>>,
  key: string,
  run: () => Promise<T>
): Promise<T> {
  const existing = flights.get(key);
  if (existing) return existing;

  const result = (() => {
    try {
      return run();
    } catch (error) {
      // A synchronous failure has no in-flight work to share.
      return Promise.reject(error);
    }
  })();

  const flight = result.then(
    value => {
      if (flights.get(key) === flight) flights.delete(key);
      return value;
    },
    error => {
      if (flights.get(key) === flight) flights.delete(key);
      throw error;
    }
  );
  flights.set(key, flight);
  return flight;
}

async function drainPendingEvictions(
  state: CacheState,
  key: string,
  first: Promise<void>
): Promise<void> {
  let pending: Promise<void> | undefined = first;
  while (pending) {
    await pending;
    pending = state.evictions.get(key);
  }
}

export async function getCachedToken(
  env: Env,
  triggerConfig: TriggerConfig
): Promise<string | null> {
  const cacheKey = tokenCacheKey(triggerConfig);
  if (cacheKey === null) return null;

  const state = getCacheState(env);
  const localToken = readLocalToken(state, cacheKey);
  if (localToken !== null) {
    logger.debug('Token cache hit', { triggerId: triggerConfig.triggerId });
    return localToken;
  }

  const inFlightMint = state.mintFlights.get(cacheKey);
  if (inFlightMint) return (await inFlightMint).token;

  const token = await singleflight(state.lookupFlights, cacheKey, async () => {
    const startedAt = Date.now();
    const generation = beginOp(state, cacheKey);
    try {
      const pendingEviction = state.evictions.get(cacheKey);
      if (pendingEviction) {
        try {
          await drainPendingEvictions(state, cacheKey, pendingEviction);
        } catch (error) {
          // The eviction delete failed, so KV may still hold a stale value. Skip the
          // read and let the caller mint a fresh token instead of caching stale data.
          logger.warn('Pending token eviction failed before lookup', {
            triggerId: triggerConfig.triggerId,
            error,
          });
          return null;
        }
      }

      const cachedToken = await env.WEBHOOK_TOKEN_CACHE.get(kvTokenKey(cacheKey));
      if (!cachedToken) return null;

      storeLocalToken(state, cacheKey, cachedToken, startedAt, generation);
      logger.debug('Token cache hit', { triggerId: triggerConfig.triggerId });
      return cachedToken;
    } finally {
      endOp(state, cacheKey);
    }
  });
  if (token !== null) return token;

  // A concurrent mint may have completed or still be running while the lookup missed.
  const mintedLocalToken = readLocalToken(state, cacheKey);
  if (mintedLocalToken !== null) return mintedLocalToken;
  const pendingMint = state.mintFlights.get(cacheKey);
  if (pendingMint) return (await pendingMint).token;
  return null;
}

export async function evictCachedToken(env: Env, triggerConfig: TriggerConfig): Promise<void> {
  const cacheKey = tokenCacheKey(triggerConfig);
  if (cacheKey === null) return;

  const state = getCacheState(env);
  // Invalidate local state and detach in-flight work before the KV delete.
  state.entries.delete(cacheKey);
  if (state.mostRecentKey === cacheKey) state.mostRecentKey = null;
  state.lookupFlights.delete(cacheKey);
  state.mintFlights.delete(cacheKey);
  if ((state.pendingOps.get(cacheKey) ?? 0) > 0) {
    state.generations.set(cacheKey, (state.generations.get(cacheKey) ?? 0) + 1);
  } else {
    state.generations.delete(cacheKey);
  }

  const previousEviction = state.evictions.get(cacheKey);
  const eviction = (async () => {
    if (previousEviction) await previousEviction.catch(() => undefined);
    await env.WEBHOOK_TOKEN_CACHE.delete(kvTokenKey(cacheKey));
  })();
  state.evictions.set(cacheKey, eviction);
  void eviction.then(
    () => {
      if (state.evictions.get(cacheKey) === eviction) state.evictions.delete(cacheKey);
    },
    () => {
      if (state.evictions.get(cacheKey) === eviction) state.evictions.delete(cacheKey);
    }
  );
  await eviction;
}

async function mintToken(env: Env, triggerConfig: TriggerConfig) {
  const tokenMintingService = getTokenMintingService(env);
  return triggerConfig.executionUserId != null
    ? await tokenMintingService.mintToken({
        userId: triggerConfig.userId,
        orgId: triggerConfig.orgId,
        executionUserId: triggerConfig.executionUserId,
        triggerId: triggerConfig.triggerId,
      })
    : await tokenMintingService.mintToken({
        userId: triggerConfig.userId,
        orgId: triggerConfig.orgId,
        triggerId: triggerConfig.triggerId,
      });
}

export async function mintAndCacheToken(
  env: Env,
  triggerConfig: TriggerConfig,
  ctx?: WaitUntilContext
): Promise<{ token: string; cached: false }> {
  const cacheKey = tokenCacheKey(triggerConfig);
  if (cacheKey === null) {
    const result = await mintToken(env, triggerConfig);
    return { token: result.token, cached: false };
  }

  logger.debug('Token cache miss, minting new token', { triggerId: triggerConfig.triggerId });

  const state = getCacheState(env);
  return singleflight(state.mintFlights, cacheKey, async () => {
    const startedAt = Date.now();
    const generation = beginOp(state, cacheKey);
    try {
      const result = await mintToken(env, triggerConfig);
      logger.debug('Token minted via Hyperdrive', {
        triggerId: triggerConfig.triggerId,
        userId: result.userId,
        isBot: result.isBot,
      });

      const pendingEviction = state.evictions.get(cacheKey);
      if (pendingEviction) {
        try {
          await drainPendingEvictions(state, cacheKey, pendingEviction);
        } catch (error) {
          // A rejected eviction delete must not discard the freshly minted token.
          // The subsequent put overwrites any stale KV value.
          logger.warn('Pending token eviction failed before caching', {
            triggerId: triggerConfig.triggerId,
            error,
          });
        }
      }

      if (isCurrentGeneration(state, cacheKey, generation)) {
        storeLocalToken(state, cacheKey, result.token, startedAt, generation);
        logger.debug('Token cached', {
          triggerId: triggerConfig.triggerId,
          ttl: TOKEN_CACHE_TTL_SECONDS,
        });

        // Keep the background write tracked by pendingOps so an eviction during the write
        // increments the generation instead of racing with it.
        beginOp(state, cacheKey);
        const kvWrite = (async () => {
          try {
            try {
              await env.WEBHOOK_TOKEN_CACHE.put(kvTokenKey(cacheKey), result.token, {
                expirationTtl: TOKEN_CACHE_TTL_SECONDS,
              });
            } catch (error) {
              logger.warn('Failed to cache token in KV', {
                triggerId: triggerConfig.triggerId,
                errorType: error instanceof Error ? error.name : typeof error,
              });
              return;
            }

            if (!isCurrentGeneration(state, cacheKey, generation)) {
              try {
                await env.WEBHOOK_TOKEN_CACHE.delete(kvTokenKey(cacheKey));
              } catch (error) {
                logger.warn('Failed to remove stale token from KV', {
                  triggerId: triggerConfig.triggerId,
                  errorType: error instanceof Error ? error.name : typeof error,
                });
              }
            }
          } finally {
            endOp(state, cacheKey);
          }
        })();

        // Without waitUntil, await the write so it cannot be canceled when the caller returns.
        if (ctx) {
          try {
            ctx.waitUntil(kvWrite);
          } catch (error) {
            logger.warn('Failed to register token cache write for background completion', {
              triggerId: triggerConfig.triggerId,
              errorType: error instanceof Error ? error.name : typeof error,
            });
          }
        } else {
          await kvWrite;
        }
      }

      return { token: result.token, cached: false as const };
    } finally {
      endOp(state, cacheKey);
    }
  });
}

export async function getOrMintToken(
  env: Env,
  triggerConfig: TriggerConfig,
  ctx?: WaitUntilContext
): Promise<{ token: string; cached: boolean }> {
  const cacheKey = tokenCacheKey(triggerConfig);
  if (cacheKey !== null) {
    const localToken = readLocalToken(getCacheState(env), cacheKey);
    if (localToken !== null) {
      logger.debug('Token cache hit', { triggerId: triggerConfig.triggerId });
      return { token: localToken, cached: true };
    }
  }

  const cachedToken = await getCachedToken(env, triggerConfig);
  if (cachedToken) return { token: cachedToken, cached: true };

  // A concurrent mint may have populated the local cache while the lookup was pending.
  if (cacheKey !== null) {
    const localToken = readLocalToken(getCacheState(env), cacheKey);
    if (localToken !== null) return { token: localToken, cached: true };
  }

  return mintAndCacheToken(env, triggerConfig, ctx);
}
