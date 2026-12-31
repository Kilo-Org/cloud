/**
 * Pure bootstrap routing decision, extracted from the inline if-chain in
 * `_layout.tsx`'s auth effect. Consumed by BOTH the routing effect and the
 * render gating derivations. Keep in lockstep with that effect — do not
 * refactor either in isolation.
 */

type BootstrapDecisionTag =
  | 'settle-language-error'
  | 'wait-loading'
  | 'redirect-force-update'
  | 'settle-force-update'
  | 'exit-force-update'
  | 'settle-restore-error'
  | 'settle-login'
  | 'redirect-login'
  | 'settle-user-error'
  | 'settle-consent-error'
  | 'wait-user-consent'
  | 'settle-consent'
  | 'redirect-consent'
  | 'redirect-app'
  | 'settle-app';

export type BootstrapDecisionInput = {
  isLoading: boolean;
  updateRequired: boolean;
  inForceUpdate: boolean;
  inAuthGroup: boolean;
  hasToken: boolean;
  userIdLoading: boolean;
  userIdError: boolean;
  consentCheckError: boolean;
  consentChecked: boolean;
  needsConsent: boolean;
  onConsentRoute: boolean;
  onConsentReviewRoute: boolean;
  /** A legal document screen. The consent surfaces open it, so while consent is
   *  still needed it counts as a consent route: the reader has to be able to
   *  read the policy before deciding. */
  onLegalRoute: boolean;
  languageReloadFailed: boolean;
  /** Every retried startup credential read failed: the stored session could
   *  not be read, so it is not known to be gone. */
  restoreFailed: boolean;
};

export type StartupErrorSurface = 'language-reload' | 'restore' | 'user' | 'consent' | null;

export type BootstrapDecision = {
  tag: BootstrapDecisionTag;
  /** The one canonical startup error surface, chosen by the same precedence
   *  as routing: language > restore > user > consent. User and consent require
   *  a token; restore is independent of loading so a retry keeps it held. */
  errorSurface: StartupErrorSurface;
  hasUserBootstrapError: boolean;
  hasConsentBootstrapError: boolean;
  hasLanguageReloadError: boolean;
  hasRestoreError: boolean;
  hasBootstrapError: boolean;
  hidden: boolean;
};

function resolveErrorSurface(input: BootstrapDecisionInput): StartupErrorSurface {
  if (input.languageReloadFailed) {
    return 'language-reload';
  }
  if (input.restoreFailed) {
    return 'restore';
  }
  if (!input.hasToken) {
    return null;
  }
  if (input.userIdError) {
    return 'user';
  }
  if (input.consentCheckError) {
    return 'consent';
  }
  return null;
}

// Order mirrors the auth effect's if-chain exactly: earlier branches win.
function resolveBootstrapTag(input: BootstrapDecisionInput): BootstrapDecisionTag {
  const errorSurface = resolveErrorSurface(input);
  if (errorSurface === 'language-reload') {
    return 'settle-language-error';
  }
  if (input.isLoading) {
    return 'wait-loading';
  }
  if (input.updateRequired) {
    return input.inForceUpdate ? 'settle-force-update' : 'redirect-force-update';
  }
  if (input.inForceUpdate) {
    return 'exit-force-update';
  }
  // Ahead of the login branch on purpose: a failed credential read leaves
  // `hasToken` false, so `redirect-login` must not fire under the error
  // screen and route a still-signed-in person to login.
  if (errorSurface === 'restore') {
    return 'settle-restore-error';
  }
  if (!input.hasToken) {
    return input.inAuthGroup ? 'settle-login' : 'redirect-login';
  }
  if (errorSurface === 'user') {
    return 'settle-user-error';
  }
  if (errorSurface === 'consent') {
    return 'settle-consent-error';
  }
  if (input.userIdLoading || !input.consentChecked) {
    return 'wait-user-consent';
  }
  if (input.needsConsent) {
    // A legal document opened from the consent card must survive the gate: the
    // card reads the policy before the decision, and redirecting it back to the
    // card made the link look dead.
    return input.onConsentRoute || input.onLegalRoute ? 'settle-consent' : 'redirect-consent';
  }
  if ((input.onConsentRoute && !input.onConsentReviewRoute) || input.inAuthGroup) {
    return 'redirect-app';
  }
  return 'settle-app';
}

/**
 * Whether the tree needs the loading surface painted over it.
 *
 * `hidden` is true during the initial launch too, but the native splash and
 * `AnimatedSplashOverlay` cover that window. Once startup has settled (the
 * splash has handed over), a hidden tree is an exposed empty background: the
 * post-sign-in redirect/consent window is the reported case
 * (app-blank-after-oauth). `startupFinished` is the splash handover signal, so
 * the surface is only requested for the windows the splash no longer covers.
 *
 * `signingOut` covers the teardown before that redirect: the session revoke,
 * push unregister and credential deletes run over the network for seconds,
 * while the token — and so the whole signed-in tree — is still published. The
 * screen being left is already stale (the account is being revoked) and the
 * window ended on a bare background or the previous screen (explorer
 * signout-loading), so the wait surface owns it until the login screen mounts.
 */
export function shouldShowBootstrapLoading(input: {
  readonly startupFinished: boolean;
  readonly hidden: boolean;
  readonly signingOut: boolean;
}): boolean {
  return input.startupFinished && (input.hidden || input.signingOut);
}

/**
 * Whether the wait surface may mount behind the tree.
 *
 * The restore and blocked surfaces are opaque full-screen overlays that own the
 * screen, so the wait surface must not mount under them: its
 * `accessibilityRole="progressbar"` would stay in the accessibility tree behind
 * an overlay the reader cannot see it through. The three surfaces are therefore
 * exclusive.
 */
export function shouldShowBootstrapLoadingSurface(input: {
  readonly showBootstrapLoading: boolean;
  readonly showRestoreError: boolean;
  readonly showBlockedAccountError: boolean;
}): boolean {
  return input.showBootstrapLoading && !input.showRestoreError && !input.showBlockedAccountError;
}

/**
 * Whether the hidden → visible transition announces the app as ready and
 * focuses the wrapper.
 *
 * `wasHidden` makes it a transition, and the wrapper must actually be revealed:
 * a bootstrap error unmounts it, and a full-screen overlay that owns the screen
 * (the blocked explanation) keeps it out of both accessibility trees, so in
 * both cases the announcement would describe a tree the reader cannot reach.
 */
export function shouldAnnounceContentReady(input: {
  readonly wasHidden: boolean;
  readonly wrapperObscured: boolean;
  readonly hasBootstrapError: boolean;
  readonly showBlockedAccountError: boolean;
}): boolean {
  return (
    input.wasHidden &&
    !input.wrapperObscured &&
    !input.hasBootstrapError &&
    !input.showBlockedAccountError
  );
}

/**
 * Whether the bootstrap gate has settled into the app shell.
 *
 * Derived from the canonical routing decision so shell-readiness consumers
 * cannot drift from the auth effect: only the `settle-app` tag means none of
 * the earlier language, loading, update, restore, auth, user, or consent
 * branches apply.
 */
export function isBootstrapShellReady(input: BootstrapDecisionInput): boolean {
  return resolveBootstrapTag(input) === 'settle-app';
}

export function resolveBootstrapDecision(input: BootstrapDecisionInput): BootstrapDecision {
  const errorSurface = resolveErrorSurface(input);
  const hasUserBootstrapError = errorSurface === 'user';
  const hasConsentBootstrapError = errorSurface === 'consent';
  const hasLanguageReloadError = errorSurface === 'language-reload';
  const hasRestoreError = errorSurface === 'restore';
  const hasBootstrapError = errorSurface !== null;
  const consentLoading =
    input.hasToken &&
    !input.consentChecked &&
    !input.inAuthGroup &&
    !input.inForceUpdate &&
    !input.onConsentRoute &&
    !input.onLegalRoute;
  const needsForceUpdate = input.updateRequired && !input.inForceUpdate;
  const showingForceUpdate = input.updateRequired && input.inForceUpdate;
  const needsAuth = !input.hasToken && !input.inAuthGroup;
  const needsAppRedirect = input.hasToken && input.inAuthGroup;
  const needsConsentRedirect =
    input.consentChecked && input.needsConsent && !input.onConsentRoute && !input.onLegalRoute;
  const needsRedirect =
    !input.isLoading &&
    (needsForceUpdate ||
      (!showingForceUpdate && (needsAuth || needsAppRedirect || needsConsentRedirect)));
  const hidden = errorSurface === null && (input.isLoading || needsRedirect || consentLoading);

  return {
    tag: resolveBootstrapTag(input),
    errorSurface,
    hasUserBootstrapError,
    hasConsentBootstrapError,
    hasLanguageReloadError,
    hasRestoreError,
    hasBootstrapError,
    hidden,
  };
}
