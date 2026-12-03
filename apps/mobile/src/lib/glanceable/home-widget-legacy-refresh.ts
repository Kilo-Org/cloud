import { buildOpaqueScopeKey } from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  buildHomeWidgetPresentation,
  buildHomeWidgetPresentationTimeline,
  homeWidgetRefreshAt,
} from '@kilocode/app-shared/home-widget';

import {
  deferUnavailableKeychain,
  type HomeWidgetRefreshModule,
  reportHomeWidgetRefreshError as report,
} from '../../../modules/home-widget-refresh/bridge';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutTeardownActive } from '@/lib/auth/token-owner';
import { API_BASE_URL } from '@/lib/config';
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
import { getLastHomeWidgetData } from './home-widget-data';

export type LegacyHomeWidgetCredential = {
  scopeKey: string;
  accountEpoch: number;
  token: string;
  expiresAt: number;
};

type LegacyRefreshRevocation = {
  scopeKey: string;
  authEpoch: number;
  orgConfirmationEpoch: number;
};

/** The module state the legacy provision path shares with the UTS path. */
export type LegacyRefreshState = {
  module: HomeWidgetRefreshModule | null;
  getEpoch(): number;
  setEpoch(epoch: number): void;
  /** The pending clear, read without yielding so a later clear still wins the epoch race. */
  pendingClear(): Promise<void> | null;
  clear(): Promise<void>;
  getRevoked(): LegacyRefreshRevocation | null;
  setRevoked(value: LegacyRefreshRevocation | null): void;
  getCredential(): LegacyHomeWidgetCredential | null;
  setCredential(value: LegacyHomeWidgetCredential | null): void;
};

/**
 * The legacy credential provision path, kept for builds that still use legacy auth. It asks the
 * Web app for the widget's own read credential and configures the native refresh with it.
 */
export async function syncLegacyHomeWidgetRefresh(
  context: { userId: string; organizationId: string | null },
  state: LegacyRefreshState
): Promise<void> {
  const native = state.module;
  if (native === null || isGlanceableFixtureHeld()) {
    return;
  }
  const pendingClear = state.pendingClear();
  if (pendingClear !== null) {
    await pendingClear;
  }
  const data = getLastHomeWidgetData();
  if (
    data === null ||
    data.snapshot.status === 'signed_out' ||
    data.snapshot.status === 'privacy' ||
    isSignOutTeardownActive() ||
    isGlanceableOrgLost()
  ) {
    await state.clear();
    return;
  }
  const scopeKey = buildOpaqueScopeKey(context);
  if (data.snapshot.scopeKey !== scopeKey) {
    return;
  }
  state.setEpoch(state.getEpoch() + 1);
  let epoch = state.getEpoch();
  const authEpoch = currentAuthEpoch();
  const blankEpoch = getTerminalBlankEpoch();
  const superseded = () =>
    state.getEpoch() !== epoch ||
    currentAuthEpoch() !== authEpoch ||
    getTerminalBlankEpoch() !== blankEpoch ||
    isSignOutTeardownActive() ||
    isGlanceableOrgLost() ||
    isGlanceableFixtureHeld() ||
    getLastHomeWidgetData()?.snapshot.scopeKey !== scopeKey;
  const revoked = state.getRevoked();
  if (
    revoked?.scopeKey === scopeKey &&
    revoked.authEpoch === authEpoch &&
    revoked.orgConfirmationEpoch === getGlanceableOrgConfirmationEpoch()
  ) {
    return;
  }
  try {
    epoch = Math.max(epoch, native.getOperationEpoch() + 1);
    state.setEpoch(epoch);
    let configured = state.getCredential();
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
      state.setCredential(configured);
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
      await native.configure(payload);
    } catch (error) {
      if (!superseded() && !deferUnavailableKeychain(error)) {
        report(error, 'configure_native_refresh');
      }
    }
  } catch (error) {
    if (!superseded() && !isExpectedAuthFailure(error)) {
      if (isTrpcClientError(error) && readTrpcErrorField(error, 'code') === 'UNAUTHORIZED') {
        state.setRevoked({
          scopeKey,
          authEpoch,
          orgConfirmationEpoch: getGlanceableOrgConfirmationEpoch(),
        });
        await state.clear();
      } else if (!isAlreadyReportedNetworkError(error)) {
        report(error, 'configure_native_refresh');
      }
    }
  }
}
