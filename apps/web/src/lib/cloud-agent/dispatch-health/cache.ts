import type { DispatchHealthEvaluation } from './detector';

export const DISPATCH_HEALTH_CACHE_TTL_MS = 5_000;

export type DispatchHealthCacheEntry = {
  evaluation: DispatchHealthEvaluation;
  timestamp: Date;
};

type CachedEntry = {
  entry: DispatchHealthCacheEntry;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
};

type InflightEvaluation = {
  promise: Promise<DispatchHealthCacheEntry>;
};

let cached: CachedEntry | null = null;
let inflight: InflightEvaluation | null = null;
let generation = 0;

function clearCached(): void {
  if (cached) {
    clearTimeout(cached.timer);
    cached = null;
  }
}

export function invalidateDispatchHealthCache(): void {
  generation += 1;
  clearCached();
  inflight = null;
}

export function getCachedDispatchHealthEvaluation(
  now: number = Date.now()
): DispatchHealthCacheEntry | null {
  if (!cached) return null;
  if (now >= cached.expiresAt) {
    clearCached();
    return null;
  }
  return cached.entry;
}

export function getOrCreateDispatchHealthEvaluation(
  evaluate: () => Promise<DispatchHealthEvaluation>,
  now: () => number = Date.now
): Promise<DispatchHealthCacheEntry> {
  const startedAt = now();
  const hit = getCachedDispatchHealthEvaluation(startedAt);
  if (hit) return Promise.resolve(hit);
  if (inflight) return inflight.promise;

  const startGeneration = generation;
  const promise = Promise.resolve()
    .then(evaluate)
    .then(evaluation => {
      const completedAt = now();
      const timestamp = new Date(completedAt);
      if (
        generation === startGeneration &&
        completedAt - startedAt < DISPATCH_HEALTH_CACHE_TTL_MS
      ) {
        const expiresAt = startedAt + DISPATCH_HEALTH_CACHE_TTL_MS;
        const timer = setTimeout(
          () => {
            if (cached?.timer === timer) {
              cached = null;
            }
          },
          Math.max(0, expiresAt - completedAt)
        );
        (timer as { unref?: () => void }).unref?.();
        clearCached();
        cached = { entry: { evaluation, timestamp }, expiresAt, timer };
      }
      return { evaluation, timestamp };
    })
    .finally(() => {
      if (inflight?.promise === promise) {
        inflight = null;
      }
    });

  inflight = { promise };
  return promise;
}
