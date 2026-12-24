import { type ShareIntentProvider } from 'expo-share-intent';
import { type ComponentProps } from 'react';

import { type AppLockStatus } from '@/lib/app-lock-state';
import { type ShareId } from '@/lib/share-payload';

/** The provider does not re-export its own options type. */
type ShareIntentOptions = NonNullable<ComponentProps<typeof ShareIntentProvider>['options']>;

/**
 * Options for the app's single `ShareIntentProvider`.
 *
 * `resetOnBackground` defaults to `true`, which clears the native payload and
 * the JS state whenever the app leaves the foreground. The share ingest waits
 * for `isShellReadyForShare`, and a signed-out share reaches that state only
 * after a sign-in that leaves the app (OAuth browser, Apple/Google sheet), so
 * the default would drop the payload before the ingest ever runs. The ingest
 * resets the intent itself once it has copied the files.
 */
export const SHARE_INTENT_OPTIONS: ShareIntentOptions = { resetOnBackground: false };

/**
 * Guard for the share ingest effect in `_layout.tsx`. Copying the shared files
 * while signed out registers temp files that the sign-in reap in
 * `clearSessionScopedState` deletes before the gate ever reads them, so the
 * copy waits for the same `isShellReadyForShare` result the gate effect uses.
 */
export function shouldIngestShareIntent(input: {
  hasShareIntent: boolean;
  isShellReady: boolean;
}): boolean {
  return input.hasShareIntent && input.isShellReady;
}

/**
 * The guards `isShellReadyForShare` conjoins. The root layout extends its
 * shared bootstrap guards with App Lock, sign-out, blocked-account, and the
 * blocking startup error states so shares and deep links wait for a shell that
 * is genuinely usable.
 */
export type ShellReadyForShareInput = {
  hasToken: boolean;
  isLoading: boolean;
  updateRequired: boolean;
  inAuthGroup: boolean;
  inForceUpdate: boolean;
  userIdLoading: boolean;
  userIdError: boolean;
  consentCheckError: boolean;
  consentChecked: boolean;
  needsConsent: boolean;
  onConsentRoute: boolean;
  onConsentReviewRoute: boolean;
  appLockStatus: AppLockStatus;
  isSigningOut: boolean;
  accountBlocked: boolean;
  languageReloadFailed: boolean;
  restoreFailed: boolean;
};

/**
 * Conjunction of the guards that decide whether the shell is ready for pending
 * share and deep-link handling. It extends the shared bootstrap guards with
 * App Lock, sign-out, and blocked-account state, which the bootstrap decision
 * does not consume, and with the blocking startup error states, which the
 * bootstrap decision also consumes. The root layout's `shellGate` memo must
 * match these fields; the pending-share gate effect and the pending deep-link
 * consumer both read the result.
 */
export function isShellReadyForShare(input: ShellReadyForShareInput): boolean {
  return (
    !input.isLoading &&
    !input.updateRequired &&
    !input.inForceUpdate &&
    input.hasToken &&
    !input.userIdError &&
    !input.consentCheckError &&
    !input.userIdLoading &&
    input.consentChecked &&
    !input.needsConsent &&
    !input.inAuthGroup &&
    !(input.onConsentRoute && !input.onConsentReviewRoute) &&
    input.appLockStatus === 'unlocked' &&
    !input.isSigningOut &&
    !input.accountBlocked &&
    !input.languageReloadFailed &&
    !input.restoreFailed
  );
}

export function resolvePendingShareNavigation(input: {
  shareId: ShareId | null;
  onGateRoute: boolean;
}): { href: string; mode: 'push' | 'replace' } | null {
  if (input.shareId === null) {
    return null;
  }
  return {
    href: `/(app)/share-gate?shareId=${encodeURIComponent(input.shareId)}`,
    mode: input.onGateRoute ? 'replace' : 'push',
  };
}

/**
 * Latest-wins pending slot: when a newer share id replaces a different
 * pending id, return the superseded id so callers can release its payload
 * and cache copies. Same id or empty slot → null (nothing to release).
 */
export function resolveSupersededPendingShareId(
  current: ShareId | null,
  next: ShareId
): ShareId | null {
  if (current !== null && current !== next) {
    return current;
  }
  return null;
}
