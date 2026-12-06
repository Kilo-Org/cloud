import type { UtsEnvironment } from '@kilocode/uts-contracts';
import {
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  UTS_ENDPOINTS,
  isKiloExtensionRedirect,
  isKiloExtensionReleaseRedirect,
  resourceOriginOf,
} from '@kilocode/uts-contracts';

/** The issuer, resources and callback family one build signs in with. */
export interface UtsTarget {
  readonly environment: UtsEnvironment;
  readonly gatewayResource: string;
  readonly issuer: string;
  readonly resource: string;
}

function pinnedTarget(environment: UtsEnvironment): UtsTarget {
  const resource = resourceOriginOf(environment, KILO_API_AUDIENCE);
  const gatewayResource = resourceOriginOf(environment, KILO_GATEWAY_AUDIENCE);
  if (resource === null || gatewayResource === null) {
    throw new Error(`No Kilo API or gateway resource origin is registered in ${environment}.`);
  }
  return { environment, gatewayResource, issuer: UTS_ENDPOINTS[environment].issuer, resource };
}

/** The exact target of each environment; neither can reach the other's issuer or resource. */
export const UTS_TARGETS = {
  dev: pinnedTarget('development'),
  production: pinnedTarget('production'),
} satisfies Readonly<Record<'dev' | 'production', UtsTarget>>;

/**
 * `wxt serve` and every other local run sign in with the local UTS. A release build
 * (`wxt build`/`wxt zip`, mode `production`) and the e2e build (mode `e2e`, which intercepts
 * every request) sign in with production UTS: there is no switch and no legacy alternative.
 */
export function isLocalBuild(): boolean {
  return import.meta.env.MODE !== 'production' && import.meta.env.MODE !== 'e2e';
}

/** The UTS target this build signs in with. */
export function extensionUtsTarget(): UtsTarget {
  return isLocalBuild() ? UTS_TARGETS.dev : UTS_TARGETS.production;
}

/**
 * The only callbacks `target` accepts. A release build receives one of the pinned release
 * callbacks; a development run receives its own enrolled local extension callback and never a
 * released one. Each side refuses the other's identity, so neither environment can answer the
 * other's authorization.
 */
export function acceptsCallback(target: UtsTarget, uri: string): boolean {
  return target.environment === 'production'
    ? isKiloExtensionReleaseRedirect(uri)
    : isKiloExtensionRedirect(uri) && !isKiloExtensionReleaseRedirect(uri);
}
