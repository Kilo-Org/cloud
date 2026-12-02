import type { UtsEnvironment } from '@kilocode/uts-contracts';
import {
  KILO_API_AUDIENCE,
  UTS_ENDPOINTS,
  isKiloExtensionRedirect,
  isKiloExtensionReleaseRedirect,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { isUtsTargetSelector } from './uts-target-selector';
import type { UtsTargetSelector } from './uts-target-selector';

/** The issuer, resource and callback family one build-time selector pins. */
export interface UtsTarget {
  readonly environment: UtsEnvironment;
  readonly issuer: string;
  readonly resource: string;
  readonly selector: UtsTargetSelector;
}

function pinnedTarget(selector: UtsTargetSelector, environment: UtsEnvironment): UtsTarget {
  const resource = resourceOriginOf(environment, KILO_API_AUDIENCE);
  if (resource === null) {
    throw new Error(`No Kilo API resource origin is registered in ${environment}.`);
  }
  return { environment, issuer: UTS_ENDPOINTS[environment].issuer, resource, selector };
}

/** The exact target each selector names; neither can reach the other's issuer or resource. */
export const UTS_TARGETS = {
  dev: pinnedTarget('dev', 'development'),
  production: pinnedTarget('production', 'production'),
} satisfies Readonly<Record<UtsTargetSelector, UtsTarget>>;

/** The selector's target, or null when the build has not selected one (the default). */
export function resolveUtsTarget(selector: string | undefined): UtsTarget | null {
  return isUtsTargetSelector(selector) ? UTS_TARGETS[selector] : null;
}

/** The enabled target of this build. Only the UTS side-panel entrypoint calls it. */
export function extensionUtsTarget(): UtsTarget {
  const target = resolveUtsTarget(import.meta.env.VITE_EXTENSION_UTS_TARGET);
  if (target === null) {
    throw new Error('UTS sign-in is not enabled in this build.');
  }
  return target;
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
