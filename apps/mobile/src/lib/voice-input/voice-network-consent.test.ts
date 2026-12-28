import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => new Map<string, string>());

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async (key: string) => {
    await Promise.resolve();
    return store.get(key) ?? null;
  }),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    await Promise.resolve();
    store.set(key, value);
  }),
}));

/* eslint-disable import/first */
import * as SecureStore from 'expo-secure-store';
import { CONSENT_USER_KEY_PREFIX, VOICE_NETWORK_CONSENT_KEY_PREFIX } from '@/lib/storage-keys';
import {
  clearVoiceNetworkConsentCache,
  readVoiceNetworkConsent,
  subscribeToVoiceNetworkConsent,
  VOICE_NETWORK_CONSENT_CACHE_MAX_ENTRIES,
  VOICE_NETWORK_CONSENT_CACHE_TTL_MS,
  type VoiceNetworkConsent,
  writeVoiceNetworkConsent,
} from './voice-network-consent';
/* eslint-enable import/first */

// Hex-encoded "user-1" is "757365722d31".
const USER_1_HEX = '757365722d31';

describe('voice network consent', () => {
  beforeEach(() => {
    store.clear();
    clearVoiceNetworkConsentCache();
    vi.clearAllMocks();
  });

  it('round-trips a decision per user', async () => {
    await writeVoiceNetworkConsent('user-1', 'granted');
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');

    await writeVoiceNetworkConsent('user-2', 'declined');
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
    expect(await readVoiceNetworkConsent('user-2')).toBe('declined');
  });

  it('reads an absent record as unset', async () => {
    expect(await readVoiceNetworkConsent('user-1')).toBe('unset');
  });

  it('reads a corrupt record as unset', async () => {
    store.set(`${VOICE_NETWORK_CONSENT_KEY_PREFIX}${USER_1_HEX}`, 'garbage');
    expect(await readVoiceNetworkConsent('user-1')).toBe('unset');
  });

  it('lets a later granted overwrite a declined record (re-askable)', async () => {
    await writeVoiceNetworkConsent('user-1', 'declined');
    expect(await readVoiceNetworkConsent('user-1')).toBe('declined');

    await writeVoiceNetworkConsent('user-1', 'granted');
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
  });

  it('reports a failed write to the caller instead of rejecting', async () => {
    const listener = vi.fn<(userId: string, value: VoiceNetworkConsent) => void>();
    const unsubscribe = subscribeToVoiceNetworkConsent(listener);
    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('keychain locked'));

    await expect(writeVoiceNetworkConsent('user-1', 'granted')).resolves.toBe(false);

    // Nothing was stored, so no subscriber is told the choice was kept.
    expect(listener).not.toHaveBeenCalled();
    expect(await readVoiceNetworkConsent('user-1')).toBe('unset');
    unsubscribe();
  });

  it('notifies subscribers with the decision once the write succeeds', async () => {
    const listener = vi.fn<(userId: string, value: VoiceNetworkConsent) => void>();
    const unsubscribe = subscribeToVoiceNetworkConsent(listener);

    await expect(writeVoiceNetworkConsent('user-1', 'declined')).resolves.toBe(true);

    expect(listener).toHaveBeenCalledWith('user-1', 'declined');
    unsubscribe();
  });

  it('never writes the DEC-02 analytics consent record', async () => {
    await writeVoiceNetworkConsent('user-1', 'granted');

    expect(store.has(`${CONSENT_USER_KEY_PREFIX}${USER_1_HEX}`)).toBe(false);
    expect(store.get(`${VOICE_NETWORK_CONSENT_KEY_PREFIX}${USER_1_HEX}`)).toBe('granted');
  });

  it('reuses a cached decision within the TTL without re-reading SecureStore', async () => {
    store.set(`${VOICE_NETWORK_CONSENT_KEY_PREFIX}${USER_1_HEX}`, 'granted');

    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');

    expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1);
  });

  it('re-reads SecureStore after the cache TTL expires', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      store.set(`${VOICE_NETWORK_CONSENT_KEY_PREFIX}${USER_1_HEX}`, 'granted');
      expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
      expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
      expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1_000_000 + VOICE_NETWORK_CONSENT_CACHE_TTL_MS);
      store.set(`${VOICE_NETWORK_CONSENT_KEY_PREFIX}${USER_1_HEX}`, 'declined');

      expect(await readVoiceNetworkConsent('user-1')).toBe('declined');
      expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('evicts the oldest entry once the cache reaches capacity', async () => {
    const total = VOICE_NETWORK_CONSENT_CACHE_MAX_ENTRIES + 16;
    for (let i = 0; i < total; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- writes establish insertion order for eviction
      await writeVoiceNetworkConsent(`user-${i}`, 'granted');
    }

    vi.mocked(SecureStore.getItemAsync).mockClear();

    expect(await readVoiceNetworkConsent('user-0')).toBe('granted');
    expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1);

    vi.mocked(SecureStore.getItemAsync).mockClear();
    expect(await readVoiceNetworkConsent(`user-${total - 1}`)).toBe('granted');
    expect(SecureStore.getItemAsync).not.toHaveBeenCalled();
  });

  it('does not cache an unreadable read', async () => {
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('keychain locked'));

    expect(await readVoiceNetworkConsent('user-1')).toBe('unset');

    store.set(`${VOICE_NETWORK_CONSENT_KEY_PREFIX}${USER_1_HEX}`, 'granted');
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
    expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(2);
  });

  it('updates the cache on a successful write without a later SecureStore read', async () => {
    await expect(writeVoiceNetworkConsent('user-1', 'granted')).resolves.toBe(true);
    vi.mocked(SecureStore.getItemAsync).mockClear();

    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
    expect(SecureStore.getItemAsync).not.toHaveBeenCalled();
  });

  it('invalidates a cached entry when a write fails', async () => {
    store.set(`${VOICE_NETWORK_CONSENT_KEY_PREFIX}${USER_1_HEX}`, 'granted');
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');

    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('keychain locked'));
    await expect(writeVoiceNetworkConsent('user-1', 'declined')).resolves.toBe(false);

    vi.mocked(SecureStore.getItemAsync).mockClear();
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
    expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite a newer write with a stale in-flight read', async () => {
    // eslint-disable-next-line init-declarations -- assigned synchronously by the Promise executor
    let resolveRead!: (value: string | null) => void;
    const pendingRead = new Promise<string | null>(resolve => {
      resolveRead = resolve;
    });
    vi.mocked(SecureStore.getItemAsync).mockReturnValueOnce(pendingRead);

    const readPromise = readVoiceNetworkConsent('user-1');
    await expect(writeVoiceNetworkConsent('user-1', 'granted')).resolves.toBe(true);
    resolveRead('declined');

    expect(await readPromise).toBe('granted');
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
    expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1);
  });

  it('does not let a failed in-flight read mask a newer write', async () => {
    const pendingRead = Promise.withResolvers<string | null>();
    vi.mocked(SecureStore.getItemAsync).mockReturnValueOnce(pendingRead.promise);

    const readPromise = readVoiceNetworkConsent('user-1');
    await expect(writeVoiceNetworkConsent('user-1', 'granted')).resolves.toBe(true);
    pendingRead.reject(new Error('keychain locked'));

    expect(await readPromise).toBe('granted');
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
    expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1);
  });

  it('explicitly invalidates one user or the whole cache without deleting storage', async () => {
    store.set(`${VOICE_NETWORK_CONSENT_KEY_PREFIX}${USER_1_HEX}`, 'granted');
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
    expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1);

    clearVoiceNetworkConsentCache('user-2');
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
    expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1);

    clearVoiceNetworkConsentCache('user-1');
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
    expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(2);

    clearVoiceNetworkConsentCache();
    expect(await readVoiceNetworkConsent('user-1')).toBe('granted');
    expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(3);
    expect(store.get(`${VOICE_NETWORK_CONSENT_KEY_PREFIX}${USER_1_HEX}`)).toBe('granted');
  });
});
