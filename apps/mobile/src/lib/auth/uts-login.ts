import {
  KILO_MOBILE_CLIENT_ID,
  type TokenResponse,
  UTS_AUTHORIZE_PATH,
  UTS_GRANT_TYPES,
} from '@kilocode/uts-contracts';
import { Platform } from 'react-native';

import { hasAttestationCapability } from './admission';
import { addUtsAttestation } from './uts-attestation';
import { openMobileUtsBrowser } from './uts-browser';
import { MOBILE_UTS_REDIRECT, mobileUtsConfig } from './uts-config';
import { createDpopKey, dpopThumbprint, randomOAuthValue, sha256Base64url } from './uts-dpop';
import { MobileUtsError } from './uts-error';
import {
  readScopedTokens,
  requestUtsTokens,
  revokeMobileGrant,
  tokenSelection,
} from './uts-protocol';
import { refreshGrantSchema } from './uts-record-schema';
import { type MobileUtsSession } from './uts-session';

function isSignInActive(signal: AbortSignal): boolean {
  return !signal.aborted;
}

export async function authorizeMobile(signal: AbortSignal): Promise<MobileUtsSession | null> {
  const { issuer, scopes, unattestedLoopback, localAndroidAttestation } = mobileUtsConfig();
  if (
    !unattestedLoopback &&
    !(Platform.OS === 'android' && localAndroidAttestation) &&
    !hasAttestationCapability()
  ) {
    throw new MobileUtsError('attestation_unavailable');
  }
  const [key, verifier, state] = await Promise.all([
    createDpopKey(),
    randomOAuthValue(),
    randomOAuthValue(),
  ]);
  const [challenge, jkt] = await Promise.all([sha256Base64url(verifier), dpopThumbprint(key)]);
  if (!isSignInActive(signal)) {
    return null;
  }
  const auth = tokenSelection(scopes);
  auth.set('client_id', KILO_MOBILE_CLIENT_ID);
  auth.set('redirect_uri', MOBILE_UTS_REDIRECT);
  auth.set('response_type', 'code');
  auth.set('state', state);
  auth.set('code_challenge_method', 'S256');
  auth.set('code_challenge', challenge);
  auth.set('dpop_jkt', jkt);
  const result = await openMobileUtsBrowser(
    `${issuer + UTS_AUTHORIZE_PATH}?${auth.toString()}`,
    state,
    issuer
  );
  if (!result || !isSignInActive(signal)) {
    return null;
  }
  if (result.kind !== 'code') {
    throw new MobileUtsError('authorization_refused');
  }
  const form = tokenSelection(scopes);
  form.set('grant_type', UTS_GRANT_TYPES.authorizationCode);
  form.set('redirect_uri', MOBILE_UTS_REDIRECT);
  form.set('code', result.code);
  form.set('code_verifier', verifier);
  form.set('device_platform', Platform.OS);
  const attestation = await addUtsAttestation(form, result.code);
  if (!isSignInActive(signal)) {
    return null;
  }
  let response: TokenResponse | undefined = undefined;
  try {
    response = await requestUtsTokens(key, form);
  } catch (error) {
    if (
      !isSignInActive(signal) ||
      !(error instanceof MobileUtsError) ||
      error.code !== 'attestation_required' ||
      attestation !== 'assertion'
    ) {
      throw error;
    }
    await addUtsAttestation(form, result.code, true);
    if (!isSignInActive(signal)) {
      return null;
    }
    response = await requestUtsTokens(key, form);
  }
  const refreshToken = refreshGrantSchema.parse(response.refresh_token);
  try {
    const { subject, tokens } = readScopedTokens(response, scopes);
    return { key, refreshToken, subject, tokens };
  } catch (error) {
    await revokeMobileGrant(refreshToken).catch(() => undefined);
    throw error;
  }
}
