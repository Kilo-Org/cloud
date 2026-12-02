import * as Sentry from '@sentry/react-native';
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
import { isExpectedAuthFailure } from '@/lib/auth/trpc-unauthorized';
import { isSignOutTeardownActive } from '@/lib/auth/token-owner';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { type MobileWidgetGrant, revokeMobileGrant } from '@/lib/auth/uts-protocol';
import { issueMobileWidgetGrant, widgetGrantOwner } from '@/lib/auth/uts-session';
import { mobileUtsConfig } from '@/lib/auth/uts-config';
import { widgetUtsSupported } from '@/lib/auth/uts-widget-key';
import { API_BASE_URL, WEB_BASE_URL } from '@/lib/config';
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
import { getLastHomeWidgetData, subscribeHomeWidgetData } from './home-widget-data';

export const HomeWidgetRefresh =
  requireOptionalNativeModule<HomeWidgetRefreshModule>('HomeWidgetRefresh');

let configurationEpoch = 0;
let clearPromise: Promise<void> | null = null;
let pendingUtsSync: Promise<void> | null = null;
let credential: {
  scopeKey: string;
  accountEpoch: number;
  token: string;
  expiresAt: number;
} | null = null;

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
let revokedCredential: {
  scopeKey: string;
  authEpoch: number;
  orgConfirmationEpoch: number;
} | null = null;
let reportedRevocationAuthEpoch: number | null = null;

/** Test seam: forget this process's credential and configuration state. */
export function _resetHomeWidgetRefreshForTests(): void {
  configurationEpoch = 0;
  clearPromise = null;
  credential = null;
  revokedCredential = null;
  reportedRevocationAuthEpoch = null;
}

/**
 * The credential was refused or the request failed. A refusal is terminal: the
 * dead credential is dropped from the widget and the session is told once. A
 * transport failure (offline, DNS, TLS, reset, deadline, tRPC client error) is
 * a breadcrumb the network layer already records, so it files no event; only an
 * error the network layer does not own is a defect worth reporting.
 */
async function handleRefreshFailure(
  error: unknown,
  state: { scopeKey: string; authEpoch: number }
): Promise<void> {
  if (isTrpcClientError(error) && readTrpcErrorField(error, 'code') === 'UNAUTHORIZED') {
    revokedCredential = { ...state, orgConfirmationEpoch: getGlanceableOrgConfirmationEpoch() };
    // `clear` also drops the cached credential, so the next allowed attempt
    // starts from a fresh query instead of the dead token.
    await clearHomeWidgetRefresh();
    if (reportedRevocationAuthEpoch !== state.authEpoch) {
      reportedRevocationAuthEpoch = state.authEpoch;
      // The latch already handled the revocation: breadcrumb, not an issue.
      Sentry.addBreadcrumb({
        category: 'home_widget',
        level: 'warning',
        message: 'Widget credential is no longer authorized',
        data: { 'error.subsystem': 'home_widget', 'error.operation': 'widget_credential_revoked' },
      });
    }
    return;
  }
  if (isAlreadyReportedNetworkError(error)) {
    return;
  }
  report(error, 'configure_native_refresh');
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
  configurationEpoch += 1;
  credential = null;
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
    return configureHomeWidget(HomeWidgetRefresh, context);
  }
  if (!(await widgetUtsSupported(mobileUtsConfig().environment))) {
    if (HomeWidgetRefresh.prepareUtsWidgetGrant) {
      await clearHomeWidgetRefresh();
    }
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
    let authentication:
      | { token: string }
      | { uts: { key: string } & Partial<MobileWidgetGrant> }
      | undefined = undefined;
    if (MOBILE_USES_UTS) {
      const key = widgetGrantOwner(context.userId, authEpoch);
      const state = await module.prepareUtsWidgetGrant?.(key, scopeKey, epoch);
      if (superseded() || state === 'superseded' || state === 'refused' || state === undefined) {
        return;
      }
      if (state === 'exchange') {
        child = await issueMobileWidgetGrant(context, authEpoch, key);
      }
      authentication = { uts: { key, ...child } };
    } else {
      let configuredCredential = credential;
      if (
        configuredCredential === null ||
        configuredCredential.scopeKey !== scopeKey ||
        configuredCredential.accountEpoch !== authEpoch ||
        configuredCredential.expiresAt <= Date.now() + 86_400_000
      ) {
        const issued = await trpcClient.activeSessions.widgetCredential.query({
          organizationId: context.organizationId,
        });
        if (superseded()) {
          return;
        }
        configuredCredential = { ...issued, scopeKey, accountEpoch: authEpoch };
        credential = configuredCredential;
      }
      authentication = { token: configuredCredential.token };
    }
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
      endpoint: `${MOBILE_USES_UTS ? WEB_BASE_URL : API_BASE_URL}/api/mobile/widgets`,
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
          MOBILE_USES_UTS ? new Error('Unable to protect scoped UTS widget refresh') : error,
          'configure_native_refresh'
        );
      }
    }
  } catch (error) {
    if (superseded() || deferUnavailableKeychain(error)) {
      return;
    }
    if (MOBILE_USES_UTS) {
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
    } else if (!isExpectedAuthFailure(error)) {
      await handleRefreshFailure(error, { scopeKey, authEpoch });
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
