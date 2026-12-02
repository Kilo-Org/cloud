import { type UtsEnvironment } from '@kilocode/uts-contracts';
import { requireOptionalNativeModule } from 'expo';

import { type HomeWidgetRefreshModule } from '../../../modules/home-widget-refresh/bridge';
import { MobileUtsError } from './uts-error';

const widgetModule = () =>
  requireOptionalNativeModule<HomeWidgetRefreshModule>('HomeWidgetRefresh');

/** The widget takes the UTS grant whenever the parent session runs UTS and the native module can hold the key. */
export function widgetGrantOptedIn(): boolean {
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
