import { type ShareIntentProvider } from 'expo-share-intent';
import { type ComponentProps } from 'react';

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
 * resets the intent itself once it has copied the files, and sign-out/account
 * switches reset any intent that was not ingested yet.
 */
export const SHARE_INTENT_OPTIONS: ShareIntentOptions = { resetOnBackground: false };

/**
 * How long an uningested share intent stays eligible for ingestion. A share
 * captured while signed out can survive the OAuth sign-in flow because
 * `resetOnBackground` is off, but it must not stay armed indefinitely and be
 * ingested by whichever account signs in later.
 */
export const PENDING_SHARE_INTENT_TTL_MS = 10 * 60 * 1000;

/**
 * Guard for the share ingest effect in `_layout.tsx`. Copying the shared files
 * while signed out registers temp files that the sign-in reap in
 * `clearSessionScopedState` deletes before the gate ever reads them, so the
 * copy waits for the same `isShellReadyForShare` result the gate effect uses.
 *
 * A resolved `userId` is also required: staging without one would stamp the
 * share with no owning account, which account-boundary cleanup skips.
 */
export function shouldIngestShareIntent(input: {
  hasShareIntent: boolean;
  isShellReady: boolean;
  userId: string | undefined;
}): boolean {
  return (
    input.hasShareIntent && input.isShellReady && input.userId !== undefined && input.userId !== ''
  );
}

/**
 * Whether an account boundary was crossed in a way that must discard any
 * uningested share intent: a signed-in account changed (including direct
 * account switch), or the session signed out. Resolving the first account
 * from a signed-out shell is not an account exit.
 */
export function shouldResetShareIntentOnAccountChange(input: {
  previousUserId: string | undefined;
  previousHasSession: boolean;
  nextUserId: string | undefined;
  nextHasSession: boolean;
}): boolean {
  const switchedAccount =
    input.previousUserId !== undefined &&
    input.previousUserId !== '' &&
    input.previousUserId !== input.nextUserId;
  const signedOut = input.previousHasSession && !input.nextHasSession;
  return switchedAccount || signedOut;
}

/** Whether an uningested share intent has outlived the pending-share TTL. */
export function isPendingShareIntentExpired(input: { observedAt: number; now: number }): boolean {
  return input.now - input.observedAt > PENDING_SHARE_INTENT_TTL_MS;
}

/**
 * The guards `isShellReadyForShare` conjoins. The root layout builds the
 * shared bootstrap guards once and derives the shell-only overlay guards
 * (App Lock, sign-out, blocked account) from their own state, so the bootstrap
 * decision never re-runs on those transitions.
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
  /** App Lock: false while the preference is loading or the lock screen shows. */
  appUnlocked: boolean;
  /** Sign-out teardown: the session is still published while it runs. */
  isSigningOut: boolean;
  /** The full-screen blocked-account overlay owns the screen. */
  accountBlocked: boolean;
};

/**
 * Conjunction of the guards the auth effect in `_layout.tsx` passes before its
 * success tail. Consumed by BOTH the pending-share gate effect and the pending
 * deep-link consumer. Keep in lockstep with that effect — do not refactor either
 * in isolation.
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
    input.appUnlocked &&
    !input.isSigningOut &&
    !input.accountBlocked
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
