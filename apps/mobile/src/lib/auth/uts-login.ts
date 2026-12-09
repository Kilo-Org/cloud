import {
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  type TokenResponse,
  UTS_AUTHORIZE_PATH,
  UTS_GRANT_TYPES,
  UTS_MAX_TOKENS_PER_CALL,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { Platform } from 'react-native';

import { hasAttestationCapability } from './admission';
import { addUtsAttestation } from './uts-attestation';
import { openMobileUtsBrowser } from './uts-browser';
import { MOBILE_UTS_REDIRECT, mobileUtsConfig, PROFILE_SCOPE } from './uts-config';
import { createDpopKey, dpopThumbprint, randomOAuthValue, sha256Base64url } from './uts-dpop';
import { MobileUtsError } from './uts-error';
import {
  nativeWidgetKeySchema,
  readScopedTokens,
  refreshGrantSchema,
  requestUtsTokens,
  revokeMobileGrant,
  tokenSelection,
} from './uts-protocol';
import { type MobileUtsSession } from './uts-session';
import { createUtsWidgetKey, deleteUtsWidgetKey, widgetUtsSupported } from './uts-widget-key';

function isSignInActive(signal: AbortSignal): boolean {
  return !signal.aborted;
}

/**
 * The widget's signer, or null when this platform cannot create its
 * device-bound key. A probe or key-creation failure must never fail the
 * sign-in, so it falls back to the app-only signer and no widget scope.
 */
export async function createWidgetSigner(
  environment: UtsEnvironment
): Promise<{ key: string; thumbprint: string } | null> {
  try {
    return (await widgetUtsSupported(environment)) ? await createUtsWidgetKey(environment) : null;
  } catch {
    return null;
  }
}

/** The sign-in the app asks the browser page to start. */
export type MobileBrowserSignInHint =
  /** Start this provider at once instead of the UTS chooser. */
  | { kind: 'provider'; provider: 'google' }
  /** Show the company SSO form first, optionally naming the address's domain. */
  | { kind: 'sso'; domain?: string };

export async function authorizeMobile(
  signal: AbortSignal,
  hint?: MobileBrowserSignInHint
): Promise<MobileUtsSession | null> {
  const { environment, issuer, scopes, unattestedLoopback } = mobileUtsConfig();
  if (!unattestedLoopback && !hasAttestationCapability()) {
    throw new MobileUtsError('attestation_unavailable');
  }
  // The widget is optional for sign-in: a platform that cannot create its
  // device-bound key signs in with the app-only signer and no widget scope.
  const signer = await createWidgetSigner(environment);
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
      hint,
    });
    return session;
  } finally {
    if (session === null && signer !== null) {
      await deleteUtsWidgetKey(signer.key)?.catch(() => undefined);
    }
  }
}

/**
 * Drops a session the caller never persisted: the grant is revoked and the
 * widget signing key it owns is deleted, so an aborted sign-in leaves nothing.
 */
export async function discardMobileSession(session: MobileUtsSession): Promise<void> {
  if (nativeWidgetKeySchema.safeParse(session.key).success) {
    await deleteUtsWidgetKey(session.key)?.catch(() => undefined);
  }
  await revokeMobileGrant(session.refreshToken).catch(() => undefined);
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
    hint,
  }: {
    issuer: string;
    scopes: readonly string[];
    key: string;
    jkt: string;
    widget: boolean;
    verifier: string;
    state: string;
    challenge: string;
    hint: MobileBrowserSignInHint | undefined;
  }
): Promise<MobileUtsSession | null> {
  if (!isSignInActive(signal)) {
    return null;
  }
  // Consent includes exchange authority; the app only requests access tokens for its own scopes.
  const requestedScopes = widget ? [...new Set([...scopes, KILO_API_HOME_WIDGET_SCOPE])] : scopes;
  const auth = tokenSelection(requestedScopes);
  auth.set('client_id', KILO_MOBILE_CLIENT_ID);
  auth.set('redirect_uri', MOBILE_UTS_REDIRECT);
  auth.set('response_type', 'code');
  auth.set('state', state);
  auth.set('code_challenge_method', 'S256');
  auth.set('code_challenge', challenge);
  auth.set('dpop_jkt', jkt);
  if (hint?.kind === 'provider') {
    auth.set('provider', hint.provider);
  } else if (hint?.kind === 'sso') {
    auth.set('sso', 'true');
    if (hint.domain !== undefined && hint.domain !== '') {
      auth.set('domain', hint.domain);
    }
  }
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
  // One token response carries at most `UTS_MAX_TOKENS_PER_CALL` tokens, so the code is
  // exchanged for the profile token the restore reads plus as many others as fit. The grant
  // holds every consented scope; the rest are minted lazily by refresh (`mobileAccessToken`).
  const initialScopes = [
    PROFILE_SCOPE,
    ...scopes.filter(scope => scope !== PROFILE_SCOPE).slice(0, UTS_MAX_TOKENS_PER_CALL - 1),
  ];
  const form = tokenSelection(initialScopes);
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
    const { subject, tokens } = readScopedTokens(response, initialScopes);
    return { key, refreshToken, subject, tokens };
  } catch (error) {
    await revokeMobileGrant(refreshToken).catch(() => undefined);
    throw error;
  }
}
