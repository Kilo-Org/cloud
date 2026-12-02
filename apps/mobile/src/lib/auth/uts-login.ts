import {
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  type TokenResponse,
  UTS_AUTHORIZE_PATH,
  UTS_GRANT_TYPES,
  type UtsEnvironment,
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
import { nativeWidgetKeySchema, refreshGrantSchema } from './uts-record-schema';
import { type MobileUtsSession } from './uts-session';
import { createUtsWidgetKey, deleteUtsWidgetKey, widgetUtsSupported } from './uts-widget-key';

function isSignInActive(signal: AbortSignal): boolean {
  return !signal.aborted;
}

async function createWidgetSigner(environment: UtsEnvironment) {
  try {
    if (await widgetUtsSupported(environment)) {
      const signer = await createUtsWidgetKey(environment);
      return signer;
    }
  } catch {
    // A device without a platform-protected key can still sign into the app.
  }
  return null;
}

export async function discardMobileSession(session: MobileUtsSession): Promise<void> {
  if (nativeWidgetKeySchema.safeParse(session.key).success) {
    await deleteUtsWidgetKey(session.key)?.catch(() => undefined);
  }
  await revokeMobileGrant(session.refreshToken).catch(() => undefined);
}

export async function authorizeMobile(
  signal: AbortSignal,
  { requireWidget = false }: { requireWidget?: boolean } = {}
): Promise<MobileUtsSession | null> {
  const { environment, issuer, scopes, unattestedLoopback, localAndroidAttestation } =
    mobileUtsConfig();
  if (
    !unattestedLoopback &&
    !(Platform.OS === 'android' && localAndroidAttestation) &&
    !hasAttestationCapability()
  ) {
    throw new MobileUtsError('attestation_unavailable');
  }
  if (!isSignInActive(signal)) {
    return null;
  }
  const signer = await createWidgetSigner(environment);
  if (requireWidget && signer === null) {
    throw new MobileUtsError('widget_signer_unavailable');
  }
  let session: MobileUtsSession | null = null;
  try {
    const [key, verifier, state] = await Promise.all([
      signer?.key ?? createDpopKey(),
      randomOAuthValue(),
      randomOAuthValue(),
    ]);
    const [challenge, jkt] = await Promise.all([
      sha256Base64url(verifier),
      signer?.thumbprint ?? dpopThumbprint(key),
    ]);
    session = await authorizeWithKey(signal, {
      issuer,
      scopes,
      key,
      jkt,
      widget: signer !== null,
      verifier,
      state,
      challenge,
    });
    return session;
  } finally {
    if (session === null && signer !== null) {
      await deleteUtsWidgetKey(signer.key)?.catch(() => undefined);
    }
  }
}

async function authorizeWithKey(
  signal: AbortSignal,
  {
    issuer,
    scopes,
    key,
    jkt,
    widget,
    verifier,
    state,
    challenge,
  }: {
    issuer: string;
    scopes: readonly string[];
    key: string;
    jkt: string;
    widget: boolean;
    verifier: string;
    state: string;
    challenge: string;
  }
): Promise<MobileUtsSession | null> {
  if (!isSignInActive(signal)) {
    return null;
  }
  // The app grant consents to exchange; redemption asks only for app access scopes.
  const auth = tokenSelection(widget ? [...scopes, KILO_API_HOME_WIDGET_SCOPE] : scopes);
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
