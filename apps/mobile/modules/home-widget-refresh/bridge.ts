import { addTelemetryBreadcrumb } from '@/lib/telemetry/error-sink';

export type HomeWidgetRefreshModule = {
  /** JSON text keeps null fields intact across the Expo bridge. */
  configure(payload: string): Promise<void>;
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
