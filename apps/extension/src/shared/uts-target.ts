import type { UtsEnvironment } from '@kilocode/uts-contracts';
import {
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  UTS_ENDPOINTS,
  isKiloExtensionRedirect,
  isKiloExtensionReleaseRedirect,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { isUtsTargetSelector } from './uts-target-selector';
import type { UtsTargetSelector } from './uts-target-selector';

/** The issuer, resources and callback family one build-time selector pins. */
export interface UtsTarget {
  readonly environment: UtsEnvironment;
  readonly gatewayResource: string;
  readonly issuer: string;
  readonly resource: string;
  readonly selector: UtsTargetSelector;
}

function pinnedTarget(selector: UtsTargetSelector, environment: UtsEnvironment): UtsTarget {
  const resource = resourceOriginOf(environment, KILO_API_AUDIENCE);
  const gatewayResource = resourceOriginOf(environment, KILO_GATEWAY_AUDIENCE);
  if (resource === null || gatewayResource === null) {
    throw new Error(`No Kilo API or gateway resource origin is registered in ${environment}.`);
  }
  return {
    environment,
    gatewayResource,
    issuer: UTS_ENDPOINTS[environment].issuer,
    resource,
    selector,
  };
}

/** The exact target each selector names; neither can reach the other's issuer or resource. */
export const UTS_TARGETS = {
  dev: pinnedTarget('dev', 'development'),
  production: pinnedTarget('production', 'production'),
} satisfies Readonly<Record<UtsTargetSelector, UtsTarget>>;

/** The selector's target, or null when the build has not selected one. */
export function resolveUtsTarget(selector: string | undefined): UtsTarget | null {
  return isUtsTargetSelector(selector) ? UTS_TARGETS[selector] : null;
}

/**
 * A release build (`wxt build`/`wxt zip`, or any build with mode `production`) signs in with
 * production UTS. A local build (`wxt serve`, or a build with another mode such as the e2e
 * suite's) keeps the selector so it can pin a non-production target.
 */
export function isReleaseBuild(): boolean {
  return import.meta.env.MODE === 'production';
}

/** The test suite's build: legacy fixtures, whatever selector the shell happens to export. */
export function isE2eBuild(): boolean {
  return import.meta.env.MODE === 'e2e';
}

/**
 * The UTS target this build signs in with, or null when this local build left the legacy
 * device-code sign-in in place.
 */
export function extensionUtsTarget(): UtsTarget | null {
  if (isReleaseBuild()) {
    return UTS_TARGETS.production;
  }
  if (isE2eBuild()) {
    return null;
  }
  return resolveUtsTarget(import.meta.env.VITE_EXTENSION_UTS_TARGET);
}

/**
 * The only callbacks `target` accepts. A released build receives one of the pinned release
 * callbacks; a development run receives its own enrolled local extension callback and never a
 * released one. Each side refuses the other's identity, so neither environment can answer the
 * other's authorization.
 */
export function acceptsCallback(target: UtsTarget, uri: string): boolean {
  return target.selector === 'production'
    ? isKiloExtensionReleaseRedirect(uri)
    : isKiloExtensionRedirect(uri) && !isKiloExtensionReleaseRedirect(uri);
}
