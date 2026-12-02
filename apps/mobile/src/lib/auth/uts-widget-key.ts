import { type UtsEnvironment } from '@kilocode/uts-contracts';
import { requireOptionalNativeModule } from 'expo';
import { z } from 'zod';

import { type HomeWidgetRefreshModule } from '../../../modules/home-widget-refresh/bridge';
import { dpopProof } from './uts-dpop';
import { MobileUtsError } from './uts-error';

const widgetModule = () =>
  requireOptionalNativeModule<HomeWidgetRefreshModule>('HomeWidgetRefresh');

export const nativeWidgetKeySchema = z
  .string()
  .regex(
    /^native:(development|staging|production):[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
  );

export function widgetGrantOptedIn(): boolean {
  if (process.env.EXPO_PUBLIC_MOBILE_UTS_HOME_WIDGET !== 'true') {
    return false;
  }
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

export function appUtsTokenProof(
  key: string,
  issuerTokenUrl: string,
  environment: UtsEnvironment
): string | Promise<string> {
  if (!nativeWidgetKeySchema.safeParse(key).success) {
    return dpopProof(key, issuerTokenUrl);
  }
  const module = widgetModule();
  if (!key.startsWith(`native:${environment}:`) || !module?.appUtsTokenProof) {
    throw new MobileUtsError('widget_signer_unavailable');
  }
  return module.appUtsTokenProof(key);
}

export async function deleteUtsWidgetKey(key: string | undefined): Promise<void> {
  if (key && nativeWidgetKeySchema.safeParse(key).success) {
    await widgetModule()?.deleteUtsWidgetKey?.(key);
  }
}
