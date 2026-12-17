import { createHash } from 'node:crypto';
import type {
  AutoModelPreviewProfile,
  AutoModelPreviewResult,
  BenchmarkPair,
} from '@kilocode/auto-routing-contracts';
import { normalizeGatewayPreviewPrompt } from './gateway-client';

export const DEFAULT_AUTO_MODEL_PREVIEW_CACHE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_AUTO_MODEL_PREVIEW_CACHE_MAX_ENTRIES = 100;

export interface AutoModelPreviewCacheInput {
  readonly prompt: string;
  readonly profile: AutoModelPreviewProfile;
  readonly currentModel?: BenchmarkPair;
}

interface CacheEntry {
  readonly value: AutoModelPreviewResult;
  readonly expiresAt: number;
}

export interface AutoModelPreviewCacheOptions {
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

function hashScope(rawScope: string): string {
  return rawScope ? createHash('sha256').update(rawScope).digest('hex') : '';
}

function buildCacheKey(scopeHash: string, payload: AutoModelPreviewCacheInput): string {
  const currentModel = payload.currentModel
    ? {
        model: payload.currentModel.model.trim().toLowerCase(),
        variant: payload.currentModel.variant?.trim() || null,
      }
    : null;
  return createHash('sha256')
    .update(
      JSON.stringify({
        scope: scopeHash,
        prompt: normalizeGatewayPreviewPrompt(payload.prompt),
        profile: payload.profile,
        currentModel,
      })
    )
    .digest('hex');
}

/**
 * Bounded in-memory LRU + TTL cache with in-flight singleflight coalescing for Auto Model
 * previews. Keyed by hashed account/org scope + normalized prompt + profile so repeated or
 * concurrent requests compute once (protecting the gateway's 5/min quota and avoiding duplicate
 * classifier charges) and never cache errors.
 */
export function createAutoModelPreviewCache(options: AutoModelPreviewCacheOptions = {}) {
  const maxEntries = options.maxEntries ?? DEFAULT_AUTO_MODEL_PREVIEW_CACHE_MAX_ENTRIES;
  const ttlMs = options.ttlMs ?? DEFAULT_AUTO_MODEL_PREVIEW_CACHE_TTL_MS;
  const now = options.now ?? Date.now;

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
    payload: AutoModelPreviewCacheInput,
    compute: (
      input: AutoModelPreviewCacheInput
    ) => AutoModelPreviewResult | Promise<AutoModelPreviewResult>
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
