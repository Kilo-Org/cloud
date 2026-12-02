import * as AppIntegrity from '@expo/app-integrity';
import { attestationChallengeInput, UTS_ATTESTATION_PARAMS } from '@kilocode/uts-contracts';
import { CryptoDigestAlgorithm, CryptoEncoding, digestStringAsync } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { z } from 'zod';

import { requestPlayIntegrityToken } from './admission';
import { mobileUtsConfig } from './uts-config';
import { readStoredValueWithRetry } from './secure-store-read';
import { writeStoredValue } from './secure-store-value';

const unrecognizedNativeKey = z.object({ code: z.literal('ERR_APP_INTEGRITY_INVALID_KEY') });

export async function addUtsAttestation(
  params: URLSearchParams,
  code: string,
  replaceAppleKey = false
): Promise<'assertion' | 'other'> {
  const config = mobileUtsConfig();
  if (config.unattestedLoopback) {
    return 'other';
  }
  const challenge = await digestStringAsync(
    CryptoDigestAlgorithm.SHA256,
    attestationChallengeInput(code),
    { encoding: CryptoEncoding.HEX }
  );
  if (Platform.OS === 'android') {
    params.set(UTS_ATTESTATION_PARAMS.type, 'play_integrity');
    const proof = config.localAndroidAttestation
      ? `uts-dev-android.${challenge}`
      : await requestPlayIntegrityToken(challenge);
    params.set(UTS_ATTESTATION_PARAMS.proof, proof);
    return 'other';
  }
  if (Platform.OS !== 'ios' || !AppIntegrity.isSupported) {
    throw new Error('Mobile attestation is unavailable');
  }
  const storageKey = `mobile.uts.app-attest.v1.${config.environment}`;
  const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
  const keyId = replaceAppleKey ? null : await readStoredValueWithRetry(storageKey, options);
  if (keyId) {
    try {
      const assertion = await AppIntegrity.generateAssertionAsync(keyId, challenge);
      params.set(UTS_ATTESTATION_PARAMS.type, 'app_attest_assertion');
      params.set(UTS_ATTESTATION_PARAMS.keyId, keyId);
      params.set(UTS_ATTESTATION_PARAMS.proof, assertion);
      return 'assertion';
    } catch (error) {
      if (!unrecognizedNativeKey.safeParse(error).success) {
        throw error;
      }
    }
  }
  const newKeyId = await AppIntegrity.generateKeyAsync();
  const attestation = await AppIntegrity.attestKeyAsync(newKeyId, challenge);
  await writeStoredValue(storageKey, newKeyId, options);
  params.set(UTS_ATTESTATION_PARAMS.type, 'app_attest_key');
  params.set(UTS_ATTESTATION_PARAMS.keyId, newKeyId);
  params.set(UTS_ATTESTATION_PARAMS.proof, attestation);
  return 'other';
}
