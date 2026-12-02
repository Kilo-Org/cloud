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
  type HomeWidgetData,
} from '@kilocode/app-shared/home-widget';
import { requireOptionalNativeModule } from 'expo';
import { z } from 'zod';

import {
  deferUnavailableKeychain,
  type HomeWidgetRefreshModule,
  reportHomeWidgetRefreshError as report,
} from '../../../modules/home-widget-refresh/bridge';
import { end as endLiveUpdate, setWidgetSnapshot } from '@/glanceable-android/live-update';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutTeardownActive } from '@/lib/auth/token-owner';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { type MobileWidgetGrant, revokeMobileGrant } from '@/lib/auth/uts-protocol';
import { issueMobileWidgetGrant, widgetGrantOwner } from '@/lib/auth/uts-session';
import { WEB_BASE_URL } from '@/lib/config';
import { isAlreadyReportedNetworkError } from '@/lib/telemetry/app-error-reporting';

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
let syncRevision = 0;
let pendingSync: Promise<void> | null = null;
let refusal: { scopeKey: string; authEpoch: number; orgEpoch: number } | undefined = undefined;
let lastClearedOrgEpoch = 0;

/** Test seam: forget this process's credential and configuration state. */
export function _resetHomeWidgetRefreshForTests(): void {
  configurationEpoch = 0;
  clearPromise = null;
  syncRevision = 0;
  pendingSync = null;
  refusal = undefined;
  lastClearedOrgEpoch = 0;
}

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
  syncRevision += 1;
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

type WidgetScope = { userId: string; organizationId: string | null };

/** Serialize exchanges: the issuer revokes the previous child on each exchange. */
export async function syncHomeWidgetRefresh(
  scope: WidgetScope,
  isMountCurrent: () => boolean
): Promise<void> {
  const native = HomeWidgetRefresh;
  if (!native?.prepareUtsWidgetGrant) {
    return;
  }

  const revision = ++syncRevision;
  const authEpoch = currentAuthEpoch();
  const blankEpoch = getTerminalBlankEpoch();
  const isCurrent = () =>
    isMountCurrent() &&
    authEpoch === currentAuthEpoch() &&
    blankEpoch === getTerminalBlankEpoch() &&
    !isSignOutTeardownActive() &&
    !isGlanceableOrgLost() &&
    !isGlanceableFixtureHeld();
  const previous = pendingSync;
  const pending = (async () => {
    await previous;
    await clearPromise;
    if (revision === syncRevision && isCurrent()) {
      await configureManagedWidget(native, scope, authEpoch, isCurrent);
    }
  })();
  pendingSync = pending;
  try {
    await pending;
  } finally {
    if (pendingSync === pending) {
      pendingSync = null;
    }
  }
}

function canPresentWidgetData(data: HomeWidgetData | null, scopeKey: string): data is HomeWidgetData {
  return (
    data?.snapshot.scopeKey === scopeKey &&
    data.snapshot.status !== 'signed_out' &&
    data.snapshot.status !== 'privacy'
  );
}

async function configureManagedWidget(
  native: HomeWidgetRefreshModule,
  scope: WidgetScope,
  authEpoch: number,
  isCurrent: () => boolean
): Promise<void> {
  const scopeKey = buildOpaqueScopeKey(scope);
  const orgEpoch = getGlanceableOrgConfirmationEpoch();
  if (
    refusal?.scopeKey === scopeKey &&
    refusal.authEpoch === authEpoch &&
    refusal.orgEpoch === orgEpoch
  ) {
    return;
  }

  let child: MobileWidgetGrant | undefined = undefined;
  let operationEpoch = configurationEpoch;
  const superseded = () => !isCurrent() || configurationEpoch !== operationEpoch;
  try {
    const key = widgetGrantOwner(scope.userId, authEpoch);
    if (key === undefined) {
      // A software-only app grant can sign in but cannot provision background refresh.
      await native.disableBackground?.();
      return;
    }
    operationEpoch = Math.max(configurationEpoch, native.getOperationEpoch()) + 1;
    configurationEpoch = operationEpoch;
    if (orgEpoch !== lastClearedOrgEpoch) {
      await native.clearUtsRefusal?.(key, scopeKey);
      lastClearedOrgEpoch = orgEpoch;
    }
    if (superseded()) {
      return;
    }
    const action = await native.prepareUtsWidgetGrant?.(key, scopeKey, operationEpoch);
    if (superseded() || (action !== 'reuse' && action !== 'exchange')) {
      return;
    }
    if (action === 'exchange') {
      child = await issueMobileWidgetGrant(scope, authEpoch, key);
    }
    if (superseded()) {
      return;
    }

    const stored = homeWidgetDataSchema.safeParse(await native.getData());
    if (superseded()) {
      return;
    }
    const last = getLastHomeWidgetData();
    const latest = canPresentWidgetData(last, scopeKey) ? last : null;
    const existing =
      stored.success && canPresentWidgetData(stored.data, scopeKey) &&
      (latest === null || stored.data.snapshot.updatedAt > latest.snapshot.updatedAt)
        ? stored.data
        : latest;
    const now = Date.now();
    // A fresh install has no tray cache. The scoped native fetch supplies the first real frame.
    const data = existing ?? {
      snapshot: buildGlanceableSnapshot({
        ...scope,
        sessions: [],
        now,
        accountEpoch: authEpoch,
        status: 'waiting',
      }),
      details: emptyHomeWidgetDetails(),
    };
    const copy = getHomeWidgetCopy();
    // JSON text preserves null fields across the Expo bridge.
    const applied = await native.configure(
      JSON.stringify({
        endpoint: `${WEB_BASE_URL}/api/mobile/widgets`,
        uts: { key, ...child },
        organizationId: scope.organizationId,
        scopeKey,
        accountEpoch: authEpoch,
        operationEpoch,
        copy,
        locale: copy.locale,
        data,
        home: buildHomeWidgetPresentation(data, now),
        refreshAt: existing === null ? now : homeWidgetRefreshAt(data, now),
        presentationTimeline: buildHomeWidgetPresentationTimeline(data, now),
      })
    );
    if (applied === true) {
      child = undefined;
    }
  } catch (error) {
    if (superseded() || deferUnavailableKeychain(error)) {
      return;
    }
    if (error instanceof MobileUtsError) {
      if (['superseded', 'invalid_request', 'slow_down'].includes(error.code)) {
        return;
      }
      if (error.code === 'invalid_grant' || error.code === 'invalid_scope') {
        refusal = { scopeKey, authEpoch, orgEpoch };
        await clearHomeWidgetRefresh();
        return;
      }
    }
    if (!isAlreadyReportedNetworkError(error)) {
      report(new Error('Unable to configure scoped UTS widget refresh'), 'configure_native_refresh');
    }
  } finally {
    if (child !== undefined) {
      await revokeMobileGrant(child.refreshToken).catch(() => undefined);
    }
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
