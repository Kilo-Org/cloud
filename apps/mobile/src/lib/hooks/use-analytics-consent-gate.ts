import { useEffect } from 'react';

import {
  discardPostHog,
  identifyUser,
  initPostHog,
  livePostHogClient,
  resumePostHog,
} from '@/lib/analytics/posthog';
import { initAppsFlyer, resetAppsFlyerState } from '@/lib/appsflyer';
import { isSignOutTeardownActive } from '@/lib/auth/sign-out-state';
import {
  allowsOptional,
  clearTelemetryDecision,
  currentAccountId,
  currentEpoch,
  currentGeneration,
  setTelemetryDecision,
} from '@/lib/telemetry/controller';
import { discardDeferredEvent, flushDeferredEvent } from '@/lib/telemetry/deferred-event';
import { purgePostHogPersistence } from '@/lib/telemetry/posthog-storage';

type AnalyticsConsentGateState = {
  /** True while the stored session is still being restored. */
  readonly authLoading: boolean;
  readonly hasToken: boolean;
  /** True while the signed-in user's id is still loading. */
  readonly userIdLoading: boolean;
  readonly consentChecked: boolean;
  /** True when the consent decision could not be read. */
  readonly consentCheckFailed: boolean;
  readonly needsConsent: boolean;
  readonly email: string | undefined;
  readonly accountId: string | undefined;
  readonly optionalConsent: boolean;
};

async function discardOptionalTelemetry(epoch: number): Promise<void> {
  await discardPostHog();
  if (currentEpoch() !== epoch) {
    return;
  }
  await purgePostHogPersistence();
}

/**
 * Bring telemetry up for the signed-in account once the user has answered the
 * consent screen. The client only needs rebuilding when what it was built for
 * changes: another account (a different controller generation) or another
 * optional-consent level. The consent level, not the derived capture flag, is
 * the key: a development build cannot capture either way, and a consent change
 * still has to reach Appsflyer. An unchanged build keeps its client and its
 * queued events, and a caller that only learned the email a moment later
 * identifies the running client instead.
 *
 * When a rebuild is needed, a client already running under another account, or
 * another consent state, is torn down first: its queue may hold events the
 * current consent forbids, and the capture options are constructor-only. A cold
 * start has no client, so its storage survives and `resumePostHog()` unseals
 * immediately without waiting for a teardown debounce.
 *
 * `initPostHog` then creates the client the current consent allows — capture on
 * with optional consent, flags-only without it. A flags-only client still
 * resolves feature flags for the identified person, so a flag-gated surface
 * shows the rollout decision the web shows for that account.
 */
async function startTelemetry(epoch: number, email: string | undefined): Promise<void> {
  if (currentEpoch() !== epoch) {
    return;
  }
  const live = livePostHogClient();
  if (
    live &&
    live.generation === currentGeneration() &&
    live.optionalConsent === allowsOptional()
  ) {
    if (email !== undefined && live.identifiedEmail !== email) {
      identifyUser(email);
    }
    flushDeferredEvent();
    return;
  }
  if (live) {
    await discardOptionalTelemetry(epoch);
    if (currentEpoch() !== epoch) {
      return;
    }
  }
  await resumePostHog();
  if (currentEpoch() !== epoch) {
    return;
  }
  if (allowsOptional()) {
    initAppsFlyer();
  }
  initPostHog();
  if (email) {
    identifyUser(email);
  }
  flushDeferredEvent();
}

export function useAnalyticsConsentGate({
  authLoading,
  hasToken,
  userIdLoading,
  consentChecked,
  consentCheckFailed,
  needsConsent,
  email,
  accountId,
  optionalConsent,
}: AnalyticsConsentGateState): void {
  // Every cold start passes through this state while the session, the user
  // id, or the consent decision loads. With no decision yet, wait: the
  // discard purges the SDK storage files, so the next client would start with
  // a new anonymous id and send `Application Installed` on every launch. Once
  // a decision exists, an unresolved state still tears telemetry down.
  const resolving =
    authLoading ||
    userIdLoading ||
    (hasToken && accountId !== undefined && !consentChecked && !consentCheckFailed);
  useEffect(() => {
    if (resolving && currentAccountId() === undefined) {
      return;
    }
    if (!hasToken || !consentChecked || !accountId) {
      // Sign-out clears the auth state before its analytics flush finishes;
      // the active sign-out/sign-in transition owns the flush-then-discard
      // teardown, so the gate must not discard under that in-flight flush. A
      // settled signed-out launch has no such transition and still tears down.
      if (isSignOutTeardownActive()) {
        return;
      }
      clearTelemetryDecision();
      const epoch = currentEpoch();
      resetAppsFlyerState();
      void discardOptionalTelemetry(epoch);
      return;
    }
    if (needsConsent) {
      // The consent screen is up and the user has not answered: start nothing,
      // capture or flag evaluation. The answer arrives as `needsConsent: false`.
      setTelemetryDecision(accountId, false);
      const epoch = currentEpoch();
      resetAppsFlyerState();
      void discardOptionalTelemetry(epoch);
      return;
    }
    if (!optionalConsent) {
      setTelemetryDecision(accountId, false);
      discardDeferredEvent();
      const epoch = currentEpoch();
      resetAppsFlyerState();
      void startTelemetry(epoch, email);
      return;
    }
    setTelemetryDecision(accountId, true);
    const epoch = currentEpoch();
    void startTelemetry(epoch, email);
  }, [resolving, hasToken, consentChecked, needsConsent, email, accountId, optionalConsent]);
}
