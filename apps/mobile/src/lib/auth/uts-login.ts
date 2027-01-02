import {
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  UTS_AUTHORIZE_PATH,
  UTS_MAX_TOKENS_PER_CALL,
  UTS_MOBILE_BROWSER_ADMISSION_PARAM,
  UTS_MOBILE_BROWSER_ADMISSION_VALUE,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { Platform } from 'react-native';

import { hasAttestationCapability } from './admission';
import { openMobileUtsBrowser } from './uts-browser';
import { exchangeMobileCode, type MobileCodeExchangeMode } from './uts-code-exchange';
import { MOBILE_UTS_REDIRECT, mobileUtsConfig, PROFILE_SCOPE } from './uts-config';
import { createDpopKey, dpopThumbprint, randomOAuthValue, sha256Base64url } from './uts-dpop';
import { MobileUtsError } from './uts-error';
import { nativeWidgetKeySchema, revokeMobileGrant, tokenSelection } from './uts-protocol';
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
async function createWidgetSigner(
  environment: UtsEnvironment
): Promise<{ key: string; thumbprint: string } | null> {
  try {
    return (await widgetUtsSupported(environment)) ? await createUtsWidgetKey(environment) : null;
  } catch {
    return null;
  }
}

/** Best-effort delete of a signing key whose sign-in never became a session. */
async function discardWidgetSigner(signer: { key: string } | null): Promise<void> {
  if (signer === null) {
    return;
  }
  try {
    await deleteUtsWidgetKey(signer.key);
  } catch {
    // The key is unreachable or already gone; the next sign-in creates a fresh one.
  }
}

export type MobileSignInBootstrap = {
  key: string;
  verifier: string;
  state: string;
  codeChallenge: string;
  jkt: string;
  requestedScopes: readonly string[];
};

/**
 * Prepares the shared key material for a sign-in: the optional device-bound widget signer, the
 * PKCE verifier and OAuth state, the DPoP key or widget thumbprint, and the requested scopes. A
 * sign-in that never becomes a session must not leave its widget signing key on the device.
 */
export async function withMobileSignInBootstrap<T>(
  environment: UtsEnvironment,
  scopes: readonly string[],
  run: (bootstrap: MobileSignInBootstrap) => Promise<T | null>
): Promise<T | null> {
  const signer = await createWidgetSigner(environment);
  let session: T | null = null;
  try {
    const [key, verifier, state] = await Promise.all([
      signer?.key ?? createDpopKey(),
      randomOAuthValue(),
      randomOAuthValue(),
    ]);
    const [codeChallenge, jkt] = await Promise.all([
      sha256Base64url(verifier),
      signer?.thumbprint ?? dpopThumbprint(key),
    ]);
    const requestedScopes = signer ? [...new Set([...scopes, KILO_API_HOME_WIDGET_SCOPE])] : scopes;
    session = await run({ key, verifier, state, codeChallenge, jkt, requestedScopes });
    return session;
  } finally {
    if (session === null) {
      await discardWidgetSigner(signer);
    }
  }
}

/** The sign-in the app asks the browser page to start. */
export type MobileBrowserSignInHint =
  /** Start this provider at once instead of the UTS chooser. */
  | { kind: 'provider'; provider: 'google'; loginHint?: string }
  /** Show the company SSO form first, optionally naming the address's domain. */
  | { kind: 'sso'; domain?: string; loginHint?: string }
  /** Show the chooser with this address pre-filled. */
  | { kind: 'email'; loginHint: string };

/**
 * Selects browser authorization admission mode for this platform:
 * - Android and unsupported iOS (`AppIntegrity.isSupported === false`) use Turnstile-verified
 *   interactive browser admission (`browser_verified`) against verified issuers.
 * - Supported iOS (`AppIntegrity.isSupported === true`) and unattested local loopback issuers
 *   keep the standard `attested` flow and never fall back after an App Attest failure.
 */
function mobileBrowserExchangeMode(unattestedLoopback: boolean): MobileCodeExchangeMode {
  if (unattestedLoopback) {
    return { kind: 'attested' };
  }
  if (Platform.OS === 'android') {
    return { kind: 'browser_verified' };
  }
  if (Platform.OS === 'ios' && !hasAttestationCapability()) {
    return { kind: 'browser_verified' };
  }
  return { kind: 'attested' };
}

export async function authorizeMobile(
  signal: AbortSignal,
  hint?: MobileBrowserSignInHint
): Promise<MobileUtsSession | null> {
  const { environment, issuer, scopes, unattestedLoopback } = mobileUtsConfig();
  const mode = mobileBrowserExchangeMode(unattestedLoopback);
  if (!unattestedLoopback && mode.kind === 'attested' && !hasAttestationCapability()) {
    throw new MobileUtsError('attestation_unavailable');
  }
  const session = await withMobileSignInBootstrap(environment, scopes, bootstrap =>
    authorizeWithKey(signal, { issuer, scopes, ...bootstrap, hint, mode })
  );
  return session;
}

/**
 * Drops a session the caller never persisted: the grant is revoked and the
 * widget signing key it owns is deleted, so an aborted sign-in leaves nothing.
 */
export async function discardMobileSession(session: MobileUtsSession): Promise<void> {
  if (nativeWidgetKeySchema.safeParse(session.key).success) {
    await discardWidgetSigner({ key: session.key });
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
    verifier,
    state,
    codeChallenge,
    requestedScopes,
    hint,
    mode,
  }: {
    issuer: string;
    scopes: readonly string[];
    key: string;
    jkt: string;
    verifier: string;
    state: string;
    codeChallenge: string;
    requestedScopes: readonly string[];
    hint: MobileBrowserSignInHint | undefined;
    mode: MobileCodeExchangeMode;
  }
): Promise<MobileUtsSession | null> {
  if (!isSignInActive(signal)) {
    return null;
  }
  const auth = tokenSelection(requestedScopes);
  auth.set('client_id', KILO_MOBILE_CLIENT_ID);
  auth.set('redirect_uri', MOBILE_UTS_REDIRECT);
  auth.set('response_type', 'code');
  auth.set('state', state);
  auth.set('code_challenge_method', 'S256');
  auth.set('code_challenge', codeChallenge);
  auth.set('dpop_jkt', jkt);
  if (mode.kind === 'browser_verified') {
    auth.set(UTS_MOBILE_BROWSER_ADMISSION_PARAM, UTS_MOBILE_BROWSER_ADMISSION_VALUE);
  }
  if (hint?.kind === 'provider') {
    auth.set('provider', hint.provider);
  } else if (hint?.kind === 'sso') {
    auth.set('sso', 'true');
    if (hint.domain !== undefined && hint.domain !== '') {
      auth.set('domain', hint.domain);
    }
  }
  const loginHint = hint?.loginHint?.trim();
  if (loginHint) {
    auth.set('login_hint', loginHint);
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
  return exchangeMobileCode({
    key,
    verifier,
    code: result.code,
    initialScopes,
    mode,
    isSignInActive: () => isSignInActive(signal),
  });
}
