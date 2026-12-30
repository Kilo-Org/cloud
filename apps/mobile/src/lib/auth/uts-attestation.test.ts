// eslint-disable-next-line import/no-nodejs-modules -- Compare the native adapter against Node's independent digest.
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { emailStartAttestationChallengeInput } from '@kilocode/uts-contracts';

import { addUtsAttestation, buildEmailStartAttestation } from './uts-attestation';

const native = vi.hoisted(() => ({
  platform: { OS: 'ios' },
  storedKeys: new Map<string, string>(),
  generateKey: vi.fn(),
  attestKey: vi.fn(),
  assertKey: vi.fn(),
  playIntegrity: vi.fn(),
  putKey: vi.fn(),
}));
vi.mock('react-native', () => ({ Platform: native.platform }));
vi.mock('@expo/app-integrity', () => ({
  isSupported: true,
  generateKeyAsync: native.generateKey,
  attestKeyAsync: native.attestKey,
  generateAssertionAsync: native.assertKey,
}));
vi.mock('./admission', () => ({ requestPlayIntegrityToken: native.playIntegrity }));
vi.mock('./secure-store-read', () => ({
  readStoredValueWithRetry: async () => {
    await Promise.resolve();
    return native.storedKeys.get('appAttest') ?? null;
  },
}));
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'keychain-device-only',
  setItemAsync: native.putKey,
}));
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  CryptoEncoding: { HEX: 'hex' },
  digestStringAsync: vi.fn(async (_: string, input: string) => {
    await Promise.resolve();
    return createHash('sha256').update(input).digest('hex');
  }),
}));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'http://localhost:3000' }));

const code = 'A'.repeat(43);
const challenge = createHash('sha256').update(`kilo-uts-attestation-v1:${code}`).digest('hex');

beforeEach(() => {
  vi.stubEnv('EXPO_PUBLIC_MOBILE_UTS_LOCAL_UNATTESTED', 'false');
  native.platform.OS = 'ios';
  native.generateKey.mockReset().mockResolvedValue('new-apple-key');
  native.attestKey.mockReset().mockResolvedValue('attestation');
  native.storedKeys.clear();
  native.assertKey.mockReset().mockResolvedValue('assertion');
  native.playIntegrity.mockReset().mockResolvedValue('integrity-token');
  native.putKey.mockReset().mockResolvedValue(undefined);
});

describe('mobile UTS native attestation adapter', () => {
  it('stores the new key in an isolated slot before exchange, then sends assertions', async () => {
    const initial = new URLSearchParams();
    await addUtsAttestation(initial, code);
    expect(native.attestKey).toHaveBeenCalledExactlyOnceWith('new-apple-key', challenge);
    expect(native.putKey).toHaveBeenCalledExactlyOnceWith(
      'mobile.uts.app-attest.v1.development',
      'new-apple-key',
      { keychainAccessible: 'keychain-device-only' }
    );
    expect(Object.fromEntries(initial)).toEqual({
      attestation_type: 'app_attest_key',
      attestation_key_id: 'new-apple-key',
      attestation: 'attestation',
    });
    native.storedKeys.set('appAttest', 'stored-key');
    const subsequent = new URLSearchParams();
    expect(await addUtsAttestation(subsequent, code)).toBe('assertion');
    expect(native.assertKey).toHaveBeenCalledExactlyOnceWith('stored-key', challenge);
    expect(Object.fromEntries(subsequent)).toEqual({
      attestation_type: 'app_attest_assertion',
      attestation_key_id: 'stored-key',
      attestation: 'assertion',
    });
    expect(native.attestKey).toHaveBeenCalledTimes(1);
  });

  it('passes the UTS challenge to Play Integrity without hashing it a second time', async () => {
    native.platform.OS = 'android';
    const params = new URLSearchParams();
    await addUtsAttestation(params, code);
    expect(native.playIntegrity).toHaveBeenCalledExactlyOnceWith(challenge);
    expect(Object.fromEntries(params)).toEqual({
      attestation_type: 'play_integrity',
      attestation: 'integrity-token',
    });
  });

  it('attests the email start over its own domain-separated challenge', async () => {
    const raw = 'B'.repeat(43);
    const emailChallenge = createHash('sha256')
      .update(emailStartAttestationChallengeInput(raw))
      .digest('hex');
    expect(await buildEmailStartAttestation(raw)).toEqual({
      kind: 'other',
      attestation: { type: 'app_attest_key', proof: 'attestation', key_id: 'new-apple-key' },
    });
    expect(native.attestKey).toHaveBeenCalledExactlyOnceWith('new-apple-key', emailChallenge);
    expect(emailChallenge).not.toBe(challenge);
  });

  it('answers no device proof in the unattested loopback build', async () => {
    vi.stubEnv('EXPO_PUBLIC_MOBILE_UTS_LOCAL_UNATTESTED', 'true');
    expect(await buildEmailStartAttestation('B'.repeat(43))).toBeNull();
    expect(native.attestKey).not.toHaveBeenCalled();
  });

  it('maps permanent Android Play Integrity unavailability to attestation_unavailable while preserving transient errors', async () => {
    native.platform.OS = 'android';
    native.playIntegrity.mockRejectedValueOnce({
      code: 'ERR_APP_INTEGRITY_PLAY_SERVICES_NOT_FOUND',
    });
    await expect(buildEmailStartAttestation('B'.repeat(43))).rejects.toMatchObject({
      code: 'attestation_unavailable',
    });

    const transient = { code: 'ERR_APP_INTEGRITY_NETWORK_ERROR' };
    native.playIntegrity.mockRejectedValueOnce(transient);
    await expect(buildEmailStartAttestation('B'.repeat(43))).rejects.toBe(transient);
  });
});
