import * as AppIntegrity from '@expo/app-integrity';
import {
  attestationChallengeInput,
  emailStartAttestationChallengeInput,
  UTS_ATTESTATION_PARAMS,
  type UtsNativeEmailStartAttestation,
} from '@kilocode/uts-contracts';
import { CryptoDigestAlgorithm, CryptoEncoding, digestStringAsync } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import {
  APP_ATTEST_INVALID_KEY_CODE,
  isIntegrityErrorCode,
} from '@/lib/telemetry/app-integrity-errors';
import { isPlayIntegrityUnavailableError } from '@/lib/telemetry/play-integrity-events';

import { requestPlayIntegrityToken } from './admission';
import { mobileUtsConfig } from './uts-config';
import { MobileUtsError } from './uts-error';
import { readStoredValueWithRetry } from './secure-store-read';
import { writeStoredValue } from './secure-store-value';

/** One device proof: the platform's attestation type, its payload and, for App Attest, the key id. */
export type UtsDeviceAttestation = {
  /** `assertion`: a stored App Attest key signed the challenge; `other`: a key attestation or Play. */
  kind: 'assertion' | 'other';
  attestation: UtsNativeEmailStartAttestation;
};

/**
 * The device proof over the domain-separated `challengeInput`, for every UTS request that proves
 * the app: the code exchange's attestation and the native email start's. Null in the unattested
 * loopback build, where the issuer accepts the request without one.
 */
async function buildUtsAttestation(
  challengeInput: string,
  replaceAppleKey = false
): Promise<UtsDeviceAttestation | null> {
  const config = mobileUtsConfig();
  if (config.unattestedLoopback) {
    return null;
  }
  const challenge = await digestStringAsync(CryptoDigestAlgorithm.SHA256, challengeInput, {
    encoding: CryptoEncoding.HEX,
  });
  if (Platform.OS === 'android') {
    try {
      return {
        kind: 'other',
        attestation: {
          type: 'play_integrity',
          proof: await requestPlayIntegrityToken(challenge),
        },
      };
    } catch (error) {
      if (isPlayIntegrityUnavailableError(error)) {
        throw new MobileUtsError('attestation_unavailable');
      }
      throw error;
    }
  }
  if (Platform.OS !== 'ios' || !AppIntegrity.isSupported) {
    throw new MobileUtsError('attestation_unavailable');
  }
  const storageKey = `mobile.uts.app-attest.v1.${config.environment}`;
  const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
  const keyId = replaceAppleKey ? null : await readStoredValueWithRetry(storageKey, options);
  if (keyId) {
    try {
      const assertion = await AppIntegrity.generateAssertionAsync(keyId, challenge);
      return {
        kind: 'assertion',
        attestation: { type: 'app_attest_assertion', proof: assertion, key_id: keyId },
      };
    } catch (error) {
      if (!isIntegrityErrorCode(error, APP_ATTEST_INVALID_KEY_CODE)) {
        throw error;
      }
    }
  }
  const newKeyId = await AppIntegrity.generateKeyAsync();
  const attestation = await AppIntegrity.attestKeyAsync(newKeyId, challenge);
  await writeStoredValue(storageKey, newKeyId, options);
  return {
    kind: 'other',
    attestation: { type: 'app_attest_key', proof: attestation, key_id: newKeyId },
  };
}

/** The device proof of one native email start, over its single-use `email` challenge. */
export function buildEmailStartAttestation(
  challenge: string,
  replaceAppleKey = false
): Promise<UtsDeviceAttestation | null> {
  return buildUtsAttestation(emailStartAttestationChallengeInput(challenge), replaceAppleKey);
}

/** Adds the code exchange's attestation parameters to the token request form. */
export async function addUtsAttestation(
  params: URLSearchParams,
  code: string,
  replaceAppleKey = false
): Promise<'assertion' | 'other'> {
  const built = await buildUtsAttestation(attestationChallengeInput(code), replaceAppleKey);
  if (built === null) {
    return 'other';
  }
  params.set(UTS_ATTESTATION_PARAMS.type, built.attestation.type);
  params.set(UTS_ATTESTATION_PARAMS.proof, built.attestation.proof);
  if (built.attestation.key_id !== undefined) {
    params.set(UTS_ATTESTATION_PARAMS.keyId, built.attestation.key_id);
  }
  return built.kind;
}
