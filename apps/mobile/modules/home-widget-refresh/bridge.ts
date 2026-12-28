import * as Sentry from '@sentry/react-native';
import { addTelemetryBreadcrumb } from '@/lib/telemetry/error-sink';

export type HomeWidgetRefreshModule = {
  /** JSON text keeps null fields intact across the Expo bridge. */
  configure(payload: string): Promise<boolean | undefined>;
  clear(operationEpoch: number): Promise<void>;
  getOperationEpoch(): number;
  setFixtureMode(enabled: boolean): Promise<void>;
  /** iOS only: mirror the fixture language into the widget's shared locale. */
  setFixtureLocale?(locale: string): Promise<void>;
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- raw native payload, parsed in restoreNativeHomeWidgetData
  getData(): Promise<unknown>;
  /** iOS only: the Android module registers no token getter. */
  getWidgetPushToken?(): Promise<string | null>;
  widgetsChanged(): Promise<void>;
  isCurrent(scopeKey: string, accountEpoch: number, generation: string): Promise<boolean>;
  createUtsWidgetKey?: (environment: string) => Promise<{ key: string; thumbprint: string }>;
  /** Whether the platform can create the widget's device-bound key, probed by creating one. */
  utsWidgetKeySupport?: (environment: string) => Promise<boolean>;
  /** RFC 9449 section 8: `nonce` is the issuer's latest `DPoP-Nonce`; the proof omits it when absent. */
  appUtsTokenProof?: (key: string, nonce: string | null) => Promise<string>;
  /** The same proof for the issuer's one-time ticket endpoint (`POST /tickets`). */
  appUtsTicketProof?: (key: string, nonce: string | null) => Promise<string>;
  deleteUtsWidgetKey?: (key: string) => Promise<void>;
  /** Drops the credential and stops background refresh, keeping the rendered frame. */
  disableBackground?: () => Promise<void>;
  /** Releases the refusal recorded for this key and scope after an organization reconfirmation. */
  clearUtsRefusal?: (key: string, scope: string) => Promise<void>;
  prepareUtsWidgetGrant?: (
    key: string,
    scopeKey: string,
    operationEpoch: number
  ) => Promise<'reuse' | 'exchange' | 'refused' | 'superseded'>;
};

/** Only the typed native refusal is expected; other storage failures report. */
export function deferUnavailableKeychain(error: unknown): boolean {
  if (
    !(error instanceof Error) ||
    !('code' in error) ||
    error.code !== 'ERR_HOME_WIDGET_KEYCHAIN_UNAVAILABLE'
  ) {
    return false;
  }
  addTelemetryBreadcrumb({
    category: 'home_widget',
    level: 'warning',
    message: 'Widget keychain unavailable; configuration deferred',
  });
  return true;
}

export function reportHomeWidgetRefreshError(error: unknown, operation: string): void {
  Sentry.captureException(error, {
    tags: { 'error.subsystem': 'home_widget', 'error.operation': operation },
  });
}
