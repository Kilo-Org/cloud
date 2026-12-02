import { buildOpaqueScopeKey } from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  buildHomeWidgetPresentation,
  buildHomeWidgetPresentationTimeline,
  homeWidgetRefreshAt,
} from '@kilocode/app-shared/home-widget';
import { requireOptionalNativeModule } from 'expo';

import {
  deferUnavailableKeychain,
  type HomeWidgetRefreshModule,
  reportHomeWidgetRefreshError as report,
} from '../../../modules/home-widget-refresh/bridge';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { MOBILE_USES_UTS } from '@/lib/auth/token-issuer';
import { isSignOutTeardownActive } from '@/lib/auth/token-owner';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { type MobileWidgetGrant, revokeMobileGrant } from '@/lib/auth/uts-protocol';
import { issueMobileWidgetGrant, widgetGrantOwner } from '@/lib/auth/uts-session';
import { mobileUtsConfig } from '@/lib/auth/uts-config';
import { widgetUtsSupported } from '@/lib/auth/uts-widget-key';
import { API_BASE_URL, WEB_BASE_URL } from '@/lib/config';
import { isExpectedAuthFailure } from '@/lib/auth/trpc-unauthorized';
import { trpcClient } from '@/lib/trpc';
import { isTrpcClientError, readTrpcErrorField } from '@/lib/trpc-error';
import { isAlreadyReportedNetworkError } from '@/lib/telemetry/app-error-reporting';

import {
  getGlanceableOrgConfirmationEpoch,
  getTerminalBlankEpoch,
  isGlanceableOrgLost,
} from './cleanup';
import { isGlanceableFixtureHeld } from './fixture-hold';
import { getHomeWidgetCopy } from './home-widget-copy';
import { getLastHomeWidgetData, subscribeHomeWidgetData } from './home-widget-data';

export const HomeWidgetRefresh =
  requireOptionalNativeModule<HomeWidgetRefreshModule>('HomeWidgetRefresh');

let configurationEpoch = 0;
let clearPromise: Promise<void> | null = null;
let pendingUtsSync: Promise<void> | null = null;
let legacyCredential: {
  scopeKey: string;
  accountEpoch: number;
  token: string;
  expiresAt: number;
} | null = null;
let lastClearedOrgEpoch = 0;

/**
 * A widget credential the issuer refuses stays refused for the rest of the
 * signed-in session. Every glanceable publish would otherwise ask again and
 * still leave the widget unable to refresh. The pair is the signal the app
 * already uses for "signed-in credentials changed": a new auth epoch (sign-in
 * after sign-out) or a different account/organization scope. The refusal also
 * covers a missing organization membership, which the glanceable layer treats
 * as recoverable, so the latch names the org confirmation epoch it was taken at
 * and a restored org releases it.
 */
let revokedCredential: {
  scopeKey: string;
  authEpoch: number;
  orgConfirmationEpoch: number;
} | null = null;

/** Test seam: forget this process's credential and configuration state. */
export function _resetHomeWidgetRefreshForTests(): void {
  configurationEpoch = 0;
  clearPromise = null;
  revokedCredential = null;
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

/** Drops the credential and stops wakes without blanking the rendered frame. */
async function disableBackground(): Promise<void> {
  configurationEpoch += 1;
  if (!HomeWidgetRefresh?.disableBackground) {
    await clearHomeWidgetRefresh();
    return;
  }
  try {
    await HomeWidgetRefresh.disableBackground();
  } catch (error) {
    report(error, 'disable_background');
  }
}


/**
 * The legacy credential provision path, kept for builds that still use legacy auth. It asks the
 * Web app for the widget's own read credential and configures the native refresh with it.
 */
async function syncLegacyHomeWidgetRefresh(context: {
  userId: string;
  organizationId: string | null;
}): Promise<void> {
  if (HomeWidgetRefresh === null || isGlanceableFixtureHeld()) {
    return;
  }
  if (clearPromise !== null) {
    await clearPromise;
  }
  const data = getLastHomeWidgetData();
  if (
    data === null ||
    data.snapshot.status === 'signed_out' ||
    data.snapshot.status === 'privacy' ||
    isSignOutTeardownActive() ||
    isGlanceableOrgLost()
  ) {
    await clearHomeWidgetRefresh();
    return;
  }
  const scopeKey = buildOpaqueScopeKey(context);
  if (data.snapshot.scopeKey !== scopeKey) {
    return;
  }
  configurationEpoch += 1;
  let epoch = configurationEpoch;
  const authEpoch = currentAuthEpoch();
  const blankEpoch = getTerminalBlankEpoch();
  const superseded = () =>
    configurationEpoch !== epoch ||
    currentAuthEpoch() !== authEpoch ||
    getTerminalBlankEpoch() !== blankEpoch ||
    isSignOutTeardownActive() ||
    isGlanceableOrgLost() ||
    isGlanceableFixtureHeld() ||
    getLastHomeWidgetData()?.snapshot.scopeKey !== scopeKey;
  if (
    revokedCredential?.scopeKey === scopeKey &&
    revokedCredential.authEpoch === authEpoch &&
    revokedCredential.orgConfirmationEpoch === getGlanceableOrgConfirmationEpoch()
  ) {
    return;
  }
  try {
    epoch = Math.max(epoch, HomeWidgetRefresh.getOperationEpoch() + 1);
    configurationEpoch = epoch;
    let configured = legacyCredential;
    if (
      configured?.scopeKey !== scopeKey ||
      configured.accountEpoch !== authEpoch ||
      configured.expiresAt <= Date.now() + 86_400_000
    ) {
      const issued = await trpcClient.activeSessions.widgetCredential.query({
        organizationId: context.organizationId,
      });
      if (superseded()) {
        return;
      }
      configured = { ...issued, scopeKey, accountEpoch: authEpoch };
      legacyCredential = configured;
    }
    if (superseded()) {
      return;
    }
    const now = Date.now();
    const copy = getHomeWidgetCopy();
    const payload = JSON.stringify({
      endpoint: `${API_BASE_URL}/api/mobile/widgets`,
      token: configured.token,
      organizationId: context.organizationId,
      scopeKey,
      accountEpoch: authEpoch,
      operationEpoch: epoch,
      copy,
      locale: copy.locale,
      data,
      home: buildHomeWidgetPresentation(data, now),
      refreshAt: homeWidgetRefreshAt(data, now),
      presentationTimeline: buildHomeWidgetPresentationTimeline(data, now),
    });
    try {
      await HomeWidgetRefresh.configure(payload);
    } catch (error) {
      if (!superseded() && !deferUnavailableKeychain(error)) {
        report(error, 'configure_native_refresh');
      }
    }
  } catch (error) {
    if (!superseded() && !isExpectedAuthFailure(error)) {
      if (isTrpcClientError(error) && readTrpcErrorField(error, 'code') === 'UNAUTHORIZED') {
        revokedCredential = {
          scopeKey,
          authEpoch,
          orgConfirmationEpoch: getGlanceableOrgConfirmationEpoch(),
        };
        await clearHomeWidgetRefresh();
      } else if (!isAlreadyReportedNetworkError(error)) {
        report(error, 'configure_native_refresh');
      }
    }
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
 * production writer, but fixture mode holds `syncHomeWidgetRefresh` back and
 * clears native state, so nothing else keeps the chrome in step with the copy.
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

export async function syncHomeWidgetRefresh(context: WidgetScope): Promise<void> {
  if (HomeWidgetRefresh === null || isGlanceableFixtureHeld()) {
    return;
  }
  if (!MOBILE_USES_UTS) {
    // A build still on legacy auth keeps the legacy provision/refresh path until it cuts over.
    await syncLegacyHomeWidgetRefresh(context);
    return;
  }
  if (!(await widgetUtsSupported(mobileUtsConfig().environment))) {
    await disableBackground();
    return;
  }
  const module = HomeWidgetRefresh;
  const authEpoch = currentAuthEpoch();
  const previous = pendingUtsSync;
  const sync = (async () => {
    await previous;
    if (authEpoch === currentAuthEpoch()) {
      await configureHomeWidget(module, context);
    }
  })();
  pendingUtsSync = sync;
  try {
    await sync;
  } finally {
    if (pendingUtsSync === sync) {
      pendingUtsSync = null;
    }
  }
}

async function configureHomeWidget(
  module: HomeWidgetRefreshModule,
  context: WidgetScope
): Promise<void> {
  if (clearPromise !== null) {
    await clearPromise;
  }
  if (isGlanceableFixtureHeld() || isSignOutTeardownActive()) {
    return;
  }
  const data = getLastHomeWidgetData();
  if (
    data === null ||
    data.snapshot.status === 'signed_out' ||
    data.snapshot.status === 'privacy' ||
    isSignOutTeardownActive() ||
    isGlanceableOrgLost()
  ) {
    await clearHomeWidgetRefresh();
    return;
  }
  const scopeKey = buildOpaqueScopeKey(context);
  if (data.snapshot.scopeKey !== scopeKey) {
    return;
  }
  configurationEpoch += 1;
  let epoch = configurationEpoch;
  const authEpoch = currentAuthEpoch();
  const blankEpoch = getTerminalBlankEpoch();
  const superseded = () =>
    configurationEpoch !== epoch ||
    currentAuthEpoch() !== authEpoch ||
    getTerminalBlankEpoch() !== blankEpoch ||
    isSignOutTeardownActive() ||
    isGlanceableOrgLost() ||
    isGlanceableFixtureHeld() ||
    getLastHomeWidgetData()?.snapshot.scopeKey !== scopeKey;
  if (
    revokedCredential?.scopeKey === scopeKey &&
    revokedCredential.authEpoch === authEpoch &&
    revokedCredential.orgConfirmationEpoch === getGlanceableOrgConfirmationEpoch()
  ) {
    return;
  }
  let child: MobileWidgetGrant | undefined = undefined;
  try {
    epoch = Math.max(epoch, module.getOperationEpoch() + 1);
    configurationEpoch = epoch;
    const key = widgetGrantOwner(context.userId, authEpoch);
    // An authoritative organization reconfirmation releases the native refusal
    // this scope's lost membership produced; unrelated refusals stay.
    if (getGlanceableOrgConfirmationEpoch() !== lastClearedOrgEpoch) {
      lastClearedOrgEpoch = getGlanceableOrgConfirmationEpoch();
      await module.clearUtsRefusal?.(key, scopeKey);
    }
    const state = await module.prepareUtsWidgetGrant?.(key, scopeKey, epoch);
    if (superseded() || state === 'superseded' || state === 'refused' || state === undefined) {
      return;
    }
    if (state === 'exchange') {
      child = await issueMobileWidgetGrant(context, authEpoch, key);
    }
    const authentication = { uts: { key, ...child } };
    if (superseded()) {
      return;
    }
    const now = Date.now();
    const copy = getHomeWidgetCopy();
    // The payload crosses the bridge as JSON text and the native side parses it.
    // A null field — a Personal scope's `organizationId`, a row without an
    // approval key — otherwise fails Expo's Kotlin/Swift argument conversion
    // with "Cannot convert '[object Object]' to a Kotlin type", which rejects
    // every `configure` and leaves the widget with no credential to refresh.
    const payload = JSON.stringify({
      endpoint: `${WEB_BASE_URL}/api/mobile/widgets`,
      ...authentication,
      organizationId: context.organizationId,
      scopeKey,
      accountEpoch: authEpoch,
      operationEpoch: epoch,
      copy,
      locale: copy.locale,
      data,
      home: buildHomeWidgetPresentation(data, now),
      refreshAt: homeWidgetRefreshAt(data, now),
      presentationTimeline: buildHomeWidgetPresentationTimeline(data, now),
    });
    try {
      if ((await module.configure(payload)) !== false) {
        child = undefined;
      }
    } catch (error) {
      if (!superseded() && !deferUnavailableKeychain(error)) {
        report(
          new Error('Unable to protect scoped UTS widget refresh'),
          'configure_native_refresh'
        );
      }
    }
  } catch (error) {
    if (superseded() || deferUnavailableKeychain(error)) {
      return;
    }
    if (error instanceof MobileUtsError && error.code === 'superseded') {
      return;
    }
    if (error instanceof MobileUtsError && error.code === 'invalid_request') {
      // The issuer does not offer the widget exchange while its grants are
      // off: retry after activation, keeping the snapshot and latching nothing.
      return;
    }
    if (
      error instanceof MobileUtsError &&
      ['widget_scope_not_consented', 'invalid_grant', 'invalid_scope'].includes(error.code)
    ) {
      revokedCredential = {
        scopeKey,
        authEpoch,
        orgConfirmationEpoch: getGlanceableOrgConfirmationEpoch(),
      };
      await clearHomeWidgetRefresh();
    } else if (!isAlreadyReportedNetworkError(error)) {
      report(
        new Error('Unable to configure scoped UTS widget refresh'),
        'configure_native_refresh'
      );
    }
  } finally {
    if (child) {
      await revokeMobileGrant(child.refreshToken).catch(() => undefined);
    }
  }
}

subscribeHomeWidgetData(() => {
  if (getLastHomeWidgetData() === null) {
    void clearHomeWidgetRefresh();
  }
});
