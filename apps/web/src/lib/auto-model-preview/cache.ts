import { createHash } from 'node:crypto';
import type { AutoModelPreviewResult } from '@kilocode/auto-routing-contracts';
import { buildIllustrativeAutoModelPreview, type StubPreviewInput } from './stub';

export const DEFAULT_AUTO_MODEL_PREVIEW_CACHE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_AUTO_MODEL_PREVIEW_CACHE_MAX_ENTRIES = 100;

interface CacheEntry {
  readonly value: AutoModelPreviewResult;
  readonly expiresAt: number;
}

export interface AutoModelPreviewCacheOptions {
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly compute?: (
    input: StubPreviewInput
  ) => AutoModelPreviewResult | Promise<AutoModelPreviewResult>;
}

function hashScope(rawScope: string): string {
  return rawScope ? createHash('sha256').update(rawScope).digest('hex') : '';
}

function buildCacheKey(scopeHash: string, payload: StubPreviewInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        scope: scopeHash,
        prompt: payload.prompt.trim(),
        agent: payload.agent ?? null,
        profile: payload.profile ?? null,
        currentModel: payload.currentModel
          ? {
              providerID: payload.currentModel.providerID ?? null,
              id: payload.currentModel.id,
              name: payload.currentModel.name ?? null,
              cost: payload.currentModel.cost ?? null,
            }
          : null,
      })
    )
    .digest('hex');
}

/**
 * Bounded in-memory LRU + TTL cache with in-flight singleflight coalescing for Auto Model
 * previews. Keyed by hashed account/org scope + normalized prompt + agent + profile + explicit
 * model/cost so repeated or concurrent requests compute once and never cache errors.
 */
export function createAutoModelPreviewCache(options: AutoModelPreviewCacheOptions = {}) {
  const maxEntries = options.maxEntries ?? DEFAULT_AUTO_MODEL_PREVIEW_CACHE_MAX_ENTRIES;
  const ttlMs = options.ttlMs ?? DEFAULT_AUTO_MODEL_PREVIEW_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  const compute = options.compute ?? buildIllustrativeAutoModelPreview;

  const entries = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<AutoModelPreviewResult>>();

  const get = (key: string): AutoModelPreviewResult | undefined => {
    const hit = entries.get(key);
    if (!hit) return undefined;
    if (now() >= hit.expiresAt) {
      entries.delete(key);
      return undefined;
    }
    // Refresh insertion order for LRU eviction.
    entries.delete(key);
    entries.set(key, hit);
    return hit.value;
  };

  const set = (key: string, value: AutoModelPreviewResult): void => {
    if (maxEntries <= 0 || ttlMs <= 0) return;
    entries.delete(key);
    entries.set(key, { value, expiresAt: now() + ttlMs });
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  const getOrCompute = (
    rawScope: string,
    payload: StubPreviewInput
  ): Promise<AutoModelPreviewResult> => {
    const scopeHash = hashScope(rawScope);
    const key = buildCacheKey(scopeHash, payload);

    const cached = get(key);
    if (cached) return Promise.resolve(cached);

    const pending = inflight.get(key);
    if (pending) return pending;

    const promise = Promise.resolve()
      .then(() => compute(payload))
      .then(result => {
        set(key, result);
        return result;
      })
      .finally(() => {
        if (inflight.get(key) === promise) inflight.delete(key);
      });

    inflight.set(key, promise);
    return promise;
  };

  const clear = (): void => {
    entries.clear();
  };

  return {
    getOrCompute,
    clear,
    size: () => entries.size,
  };
}
