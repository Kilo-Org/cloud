import { readStoredValueForUpdate, writeStoredValueSafe } from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';
import { encodeStorageKey, VOICE_NETWORK_CONSENT_KEY_PREFIX } from '@/lib/storage-keys';

/**
 * Per-user network-fallback consent for voice transcription (P1-I-68a). A
 * SEPARATE record from the DEC-02 analytics consent in `src/lib/consent.ts`:
 * no speech path may read or write that record.
 */
export type VoiceNetworkConsent = 'granted' | 'declined' | 'unset';

type VoiceNetworkConsentListener = (userId: string, value: VoiceNetworkConsent) => void;

const listeners = new Set<VoiceNetworkConsentListener>();

/** How long a cached decision is reused before asking SecureStore again. */
export const VOICE_NETWORK_CONSENT_CACHE_TTL_MS = 30_000;

/** Upper bound on retained per-user entries so the cache cannot grow without limit. */
export const VOICE_NETWORK_CONSENT_CACHE_MAX_ENTRIES = 64;

type CacheEntry = {
  readonly value: VoiceNetworkConsent;
  readonly expiresAt: number;
};

const cache = new Map<string, CacheEntry>();

/**
 * Bumped whenever a write or explicit invalidation changes what the cache
 * should hold, so a read that started earlier cannot overwrite newer state.
 */
let cacheGeneration = 0;

function cacheEntryFor(userId: string): VoiceNetworkConsent | undefined {
  const entry = cache.get(userId);
  if (entry === undefined) {
    return undefined;
  }
  if (entry.expiresAt <= Date.now()) {
    cache.delete(userId);
    return undefined;
  }
  return entry.value;
}

function storeCacheEntry(userId: string, value: VoiceNetworkConsent): void {
  if (!cache.has(userId) && cache.size >= VOICE_NETWORK_CONSENT_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
  cache.set(userId, { value, expiresAt: Date.now() + VOICE_NETWORK_CONSENT_CACHE_TTL_MS });
}

/**
 * Drops a user's cached decision, or the whole cache when no user is given.
 * Persisted SecureStore records are untouched; used at account boundaries.
 */
export function clearVoiceNetworkConsentCache(userId?: string): void {
  cacheGeneration += 1;
  if (userId === undefined) {
    cache.clear();
  } else {
    cache.delete(userId);
  }
}

function keyFor(userId: string): string {
  return encodeStorageKey(VOICE_NETWORK_CONSENT_KEY_PREFIX, userId);
}

function notifyVoiceNetworkConsent(userId: string, value: VoiceNetworkConsent): void {
  for (const listener of listeners) {
    listener(userId, value);
  }
}

export function subscribeToVoiceNetworkConsent(listener: VoiceNetworkConsentListener): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

export async function readVoiceNetworkConsent(userId: string): Promise<VoiceNetworkConsent> {
  const cached = cacheEntryFor(userId);
  if (cached !== undefined) {
    return cached;
  }

  const generationAtStart = cacheGeneration;
  // A failed or locked-device read is reported and treated as unset without
  // caching it, so a transient keychain failure cannot poison later reads.
  const read = await readStoredValueForUpdate(keyFor(userId));
  const value: VoiceNetworkConsent =
    read.status === 'value' && (read.value === 'granted' || read.value === 'declined')
      ? read.value
      : 'unset';

  if (cacheGeneration !== generationAtStart) {
    // A write or clear landed while this read was in flight; never let the
    // older read overwrite newer state.
    return cacheEntryFor(userId) ?? value;
  }

  if (read.status === 'unreadable') {
    return 'unset';
  }

  storeCacheEntry(userId, value);
  return value;
}

/**
 * Stores one decision and reports whether it reached the device. A failed write
 * is reported at warning level and returned as `false` rather than rejecting:
 * the settings switch rolls back and toasts on `false`, while the voice flow's
 * fire-and-forget callers stay rejection-free. Subscribers hear only about a
 * stored decision, so the in-memory state never claims a choice the device did
 * not keep — a relaunch asks again.
 */
export async function writeVoiceNetworkConsent(
  userId: string,
  value: 'granted' | 'declined'
): Promise<boolean> {
  const stored = await chainSave(keyFor(userId), async () => {
    const result = await writeStoredValueSafe(keyFor(userId), value);
    return result;
  });
  cacheGeneration += 1;
  if (stored) {
    storeCacheEntry(userId, value);
    notifyVoiceNetworkConsent(userId, value);
  } else {
    cache.delete(userId);
  }
  return stored;
}
