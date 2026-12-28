import { type UtsEnvironment } from '@kilocode/uts-contracts';
import { requireOptionalNativeModule } from 'expo';

import { type HomeWidgetRefreshModule } from '../../../modules/home-widget-refresh/bridge';
import { MobileUtsError } from './uts-error';

const widgetModule = () =>
  requireOptionalNativeModule<HomeWidgetRefreshModule>('HomeWidgetRefresh');

const probedSupport = new Map<UtsEnvironment, Promise<boolean>>();

/** Test seam: forget each environment's probed platform support. */
export function _resetWidgetUtsSupportForTests(): void {
  probedSupport.clear();
}

/**
 * The Home widget's UTS path ships with the app module, but only on a platform
 * that can create the widget's device-bound key: the native probe creates and
 * deletes a real Secure Enclave / Android Keystore key. A simulator or a device
 * without one reports unsupported, and sign-in then uses the app-only signer
 * without the widget scope. Probed once per environment.
 */
export function widgetUtsSupported(environment: UtsEnvironment): Promise<boolean> {
  const module = widgetModule();
  const probe = module?.utsWidgetKeySupport;
  if (
    !module?.createUtsWidgetKey ||
    !module.appUtsTokenProof ||
    !module.deleteUtsWidgetKey ||
    !module.prepareUtsWidgetGrant ||
    !probe
  ) {
    return Promise.resolve(false);
  }
  let probed = probedSupport.get(environment);
  if (probed === undefined) {
    probed = (async () => {
      try {
        return await probe(environment);
      } catch {
        return false;
      }
    })();
    probedSupport.set(environment, probed);
  }
  return probed;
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

/** A token-endpoint proof from the widget's device-bound key; it names the server nonce when given one. */
export function appUtsTokenProof(
  key: string,
  environment: UtsEnvironment,
  serverNonce?: string
): Promise<string> {
  const module = widgetModule();
  if (!key.startsWith(`native:${environment}:`) || !module?.appUtsTokenProof) {
    throw new MobileUtsError('widget_signer_unavailable');
  }
  return module.appUtsTokenProof(key, serverNonce ?? null);
}

/**
 * A `POST /tickets` proof from the same device-bound key. A build whose module predates the
 * ticket proof has no signer for it, so the request is refused before it is sent.
 */
export function appUtsTicketProof(
  key: string,
  environment: UtsEnvironment,
  serverNonce?: string
): Promise<string> {
  const module = widgetModule();
  if (!key.startsWith(`native:${environment}:`) || !module?.appUtsTicketProof) {
    throw new MobileUtsError('widget_signer_unavailable');
  }
  return module.appUtsTicketProof(key, serverNonce ?? null);
}

export function deleteUtsWidgetKey(key: string): Promise<void> | undefined {
  return widgetModule()?.deleteUtsWidgetKey?.(key);
}
