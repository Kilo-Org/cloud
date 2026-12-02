import { type UtsEnvironment } from '@kilocode/uts-contracts';
import { requireOptionalNativeModule } from 'expo';

import { type HomeWidgetRefreshModule } from '../../../modules/home-widget-refresh/bridge';
import { MobileUtsError } from './uts-error';

const widgetModule = () =>
  requireOptionalNativeModule<HomeWidgetRefreshModule>('HomeWidgetRefresh');

/**
 * The Home widget's UTS path ships with the app module: the four native entry
 * points are all it needs. A build without them keeps the legacy widget
 * credential instead of half-configuring the UTS one.
 */
export function widgetUtsSupported(): boolean {
  const module = widgetModule();
  return Boolean(
    module?.createUtsWidgetKey &&
    module.appUtsTokenProof &&
    module.deleteUtsWidgetKey &&
    module.prepareUtsWidgetGrant
  );
}

export function createUtsWidgetKey(
  environment: UtsEnvironment
): Promise<{ key: string; thumbprint: string }> {
  const module = widgetModule();
  if (!module?.createUtsWidgetKey) {
    return Promise.reject(new MobileUtsError('widget_signer_unavailable'));
  }
  return module.createUtsWidgetKey(environment);
}

export function appUtsTokenProof(key: string, environment: UtsEnvironment): Promise<string> {
  const module = widgetModule();
  if (!key.startsWith(`native:${environment}:`) || !module?.appUtsTokenProof) {
    throw new MobileUtsError('widget_signer_unavailable');
  }
  return module.appUtsTokenProof(key);
}

export function deleteUtsWidgetKey(key: string): Promise<void> | undefined {
  return widgetModule()?.deleteUtsWidgetKey?.(key);
}
