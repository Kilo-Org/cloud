import * as Sentry from '@sentry/react-native';
import {
  buildGlanceableSnapshot,
  buildOpaqueScopeKey,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  buildHomeWidgetPresentation,
  buildHomeWidgetPresentationTimeline,
  emptyHomeWidgetDetails,
  homeWidgetDataSchema,
  homeWidgetRefreshAt,
  homeWidgetResponseSchema,
} from '@kilocode/app-shared/home-widget';
import { requireOptionalNativeModule } from 'expo';
import { z } from 'zod';

import {
  deferUnavailableKeychain,
  type HomeWidgetRefreshModule,
} from '../../../modules/home-widget-refresh/bridge';
import { end as endLiveUpdate, setWidgetSnapshot } from '@/glanceable-android/live-update';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isExpectedAuthFailure } from '@/lib/auth/trpc-unauthorized';
import { isSignOutTeardownActive } from '@/lib/auth/token-owner';
import { API_BASE_URL } from '@/lib/config';
import { isAlreadyReportedNetworkError } from '@/lib/telemetry/app-error-reporting';
import { trpcClient } from '@/lib/trpc';
import { isTrpcClientError, readTrpcErrorField } from '@/lib/trpc-error';

import {
  getGlanceableOrgConfirmationEpoch,
  getTerminalBlankEpoch,
  isGlanceableOrgLost,
} from './cleanup';
import { isGlanceableFixtureHeld } from './fixture-hold';
import { getHomeWidgetCopy } from './home-widget-copy';
import {
  getLastHomeWidgetData,
  rememberHomeWidgetData,
  subscribeHomeWidgetData,
} from './home-widget-data';
import { getActiveUserId, getSelectedOrganizationId } from './scope';

type NativeRefreshContext = {
  scopeKey: string;
  accountEpoch: number;
  generation: string;
};

export const HomeWidgetRefresh =
  requireOptionalNativeModule<HomeWidgetRefreshModule>('HomeWidgetRefresh');

const terminalResponseSchema = z.object({ terminal: z.literal('privacy') });
let configurationEpoch = 0;
let clearPromise: Promise<void> | null = null;

function report(error: unknown, operation: string): void {
  Sentry.captureException(error, {
    tags: { 'error.subsystem': 'home_widget', 'error.operation': operation },
  });
}

/**
 * A widget credential the server refuses stays refused for the rest of the
 * signed-in session. Every glanceable publish would otherwise ask again, file
 * another event and still leave the widget unable to refresh. The pair is the
 * signal the app already uses for "signed-in credentials changed": a new auth
 * epoch (sign-in after sign-out) or a different account/organization scope.
 * The refusal also covers a missing organization membership, which the
 * glanceable layer treats as recoverable, so the latch names the org
 * confirmation epoch it was taken at and a restored org releases it.
 */
/** Test seam: forget this process's credential and configuration state. */
export function _resetHomeWidgetRefreshForTests(): void {
  configurationEpoch = 0;
  clearPromise = null;
}

/**
 * The credential was refused or the request failed. A refusal is terminal: the
 * dead credential is dropped from the widget and the session is told once. A
 * transport failure (offline, DNS, TLS, reset, deadline, tRPC client error) is
 * a breadcrumb the network layer already records, so it files no event; only an
 * error the network layer does not own is a defect worth reporting.
 */
async function clearNativeRefresh(): Promise<void> {
  try {
    configurationEpoch =
      Math.max(configurationEpoch, HomeWidgetRefresh?.getOperationEpoch() ?? 0) + 1;
    await HomeWidgetRefresh?.clear(configurationEpoch);
  } catch (error) {
    report(error, 'clear_native_refresh');
  } finally {
    clearPromise = null;
  }
}

/** Clears protected native state even when no publisher remains mounted. */
export async function clearHomeWidgetRefresh(): Promise<void> {
  configurationEpoch += 1;
  clearPromise ??= clearNativeRefresh();
  await clearPromise;
}

/**
 * Fixture capture only: mirror the active app language into the app-group locale
 * key the widget extension reads for its layout direction. `configure` is the
 * native writer, but fixture mode clears native state, so nothing else keeps
 * the chrome in step with the copy.
 * The Android module has no such key; the optional call is a no-op there.
 */
export async function syncFixtureWidgetLocale(): Promise<void> {
  try {
    await HomeWidgetRefresh?.setFixtureLocale?.(getHomeWidgetCopy().locale);
  } catch (error) {
    report(error, 'set_fixture_locale');
  }
}

/** Native callbacks cannot cross an account change, terminal blank, or newer native generation. */
export async function applyHomeWidgetResponse(
  response: unknown,
  context: NativeRefreshContext
): Promise<boolean> {
  if (HomeWidgetRefresh === null || isGlanceableFixtureHeld() || isSignOutTeardownActive()) {
    return false;
  }
  const authEpoch = currentAuthEpoch();
  const blankEpoch = getTerminalBlankEpoch();
  const [userId, organizationId] = await Promise.all([
    getActiveUserId(),
    getSelectedOrganizationId(),
  ]);
  if (
    userId === null ||
    buildOpaqueScopeKey({ userId, organizationId }) !== context.scopeKey ||
    currentAuthEpoch() !== authEpoch ||
    getTerminalBlankEpoch() !== blankEpoch ||
    isGlanceableOrgLost() ||
    isSignOutTeardownActive() ||
    isGlanceableFixtureHeld() ||
    !(await HomeWidgetRefresh.isCurrent(context.scopeKey, context.accountEpoch, context.generation))
  ) {
    return false;
  }
  if (currentAuthEpoch() !== authEpoch || getTerminalBlankEpoch() !== blankEpoch) {
    return false;
  }
  if (terminalResponseSchema.safeParse(response).success) {
    const snapshot = buildGlanceableSnapshot({
      sessions: [],
      userId,
      organizationId,
      now: Date.now(),
      accountEpoch: authEpoch,
      status: 'privacy',
    });
    rememberHomeWidgetData({ snapshot, details: emptyHomeWidgetDetails() });
    setWidgetSnapshot(snapshot);
    endLiveUpdate();
    return true;
  }
  const parsed = homeWidgetResponseSchema.safeParse(response);
  if (!parsed.success || parsed.data.snapshot.scopeKey !== context.scopeKey) {
    return false;
  }
  return rememberHomeWidgetData({ snapshot: parsed.data.snapshot, details: parsed.data.details });
}

/** Adopt native fetches after a JS restart without comparing process-local auth epochs. */
export async function restoreNativeHomeWidgetData(): Promise<void> {
  if (HomeWidgetRefresh === null || isSignOutTeardownActive() || isGlanceableFixtureHeld()) {
    return;
  }
  const authEpoch = currentAuthEpoch();
  const blankEpoch = getTerminalBlankEpoch();
  try {
    const [raw, userId, organizationId] = await Promise.all([
      HomeWidgetRefresh.getData(),
      getActiveUserId(),
      getSelectedOrganizationId(),
    ]);
    const parsed = homeWidgetDataSchema.safeParse(raw);
    if (
      !parsed.success ||
      userId === null ||
      parsed.data.snapshot.scopeKey !== buildOpaqueScopeKey({ userId, organizationId }) ||
      currentAuthEpoch() !== authEpoch ||
      getTerminalBlankEpoch() !== blankEpoch ||
      isSignOutTeardownActive() ||
      isGlanceableOrgLost()
    ) {
      return;
    }
    rememberHomeWidgetData(parsed.data);
  } catch (error) {
    report(error, 'restore_native_data');
  }
}

subscribeHomeWidgetData(() => {
  if (getLastHomeWidgetData() === null) {
    void clearHomeWidgetRefresh();
  }
});
