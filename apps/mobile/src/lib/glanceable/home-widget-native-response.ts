import { buildOpaqueScopeKey } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { homeWidgetDataSchema, homeWidgetResponseSchema } from '@kilocode/app-shared/home-widget';
import { z } from 'zod';

import { reportHomeWidgetRefreshError as report } from '../../../modules/home-widget-refresh/bridge';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

import {
  getTerminalBlankEpoch,
  isGlanceableOrgLost,
  writeNativePrivacySnapshotAndEnd,
} from './cleanup';
import { isGlanceableFixtureHeld } from './fixture-hold';
import { rememberHomeWidgetData } from './home-widget-data';
import { HomeWidgetRefresh } from './home-widget-refresh';
import { persistGlanceableSink } from './persist';
import { getActiveUserId, getSelectedOrganizationId } from './scope';
import { getGlanceableSinks } from './sink-registry';

type NativeRefreshContext = { scopeKey: string; accountEpoch: number; generation: string };
const terminalResponseSchema = z.object({ terminal: z.literal('privacy') });

/** Native callbacks cannot cross an account change, terminal blank, or newer native generation. */
export async function applyHomeWidgetResponse(
  response: unknown,
  context: NativeRefreshContext
): Promise<boolean> {
  if (HomeWidgetRefresh === null || isGlanceableFixtureHeld() || isSignOutActive()) {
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
    isSignOutActive() ||
    isGlanceableFixtureHeld() ||
    !(await HomeWidgetRefresh.isCurrent(context.scopeKey, context.accountEpoch, context.generation))
  ) {
    return false;
  }
  if (currentAuthEpoch() !== authEpoch || getTerminalBlankEpoch() !== blankEpoch) {
    return false;
  }
  if (terminalResponseSchema.safeParse(response).success) {
    const snapshot = writeNativePrivacySnapshotAndEnd();
    // Headless refresh processes may not have loaded the foreground persist
    // registration, so fence the durable mirror even when that sink is absent.
    if (!getGlanceableSinks().includes(persistGlanceableSink)) {
      persistGlanceableSink.publish(snapshot);
    }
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
  if (HomeWidgetRefresh === null || isSignOutActive() || isGlanceableFixtureHeld()) {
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
      isSignOutActive() ||
      isGlanceableOrgLost()
    ) {
      return;
    }
    rememberHomeWidgetData(parsed.data);
  } catch (error) {
    report(error, 'restore_native_data');
  }
}
