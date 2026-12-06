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
  /** The HTTP origin profile and credential fetches use; may carry a stack offset. */
  readonly apiBaseUrl: string;
  readonly environment: UtsEnvironment;
  /** The canonical OAuth audience indicator, never an offset URL. */
  readonly gatewayResource: string;
  readonly issuer: string;
  /** The canonical OAuth audience indicator, never an offset URL. */
  readonly resource: string;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** A local stack may offset its API port; a release build never reads this override. */
function localTransportBase(resource: string): string {
  const configured = import.meta.env.VITE_KILO_API_BASE_URL;
  if (configured === undefined || configured.length === 0) {
    return resource;
  }
  const url = new URL(configured);
  if (!/^https?:$/.test(url.protocol) || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`The local API transport must be loopback, not ${url.origin}`);
  }
  return url.origin;
}

function pinnedTarget(environment: UtsEnvironment): UtsTarget {
  /*
   * A local-backend harness that cannot intercept requests (the Firefox driver) names its own
   * fixture origin. Both values are required, so a half-configured build cannot sign in anywhere
   * real by accident.
   */
  const localIssuer = import.meta.env.VITE_UTS_ISSUER;
  if (
    import.meta.env.MODE === 'e2e' &&
    environment === 'development' &&
    import.meta.env.VITE_EXTENSION_LOCAL_E2E === '1' &&
    localIssuer !== undefined &&
    localIssuer.length > 0
  ) {
    /*
     * Audience indicators stay canonical: the issuer registers the development origins, not the
     * stack's offset ports, so tokens must name the canonical resources while transport URLs may
     * carry an offset.
     */
    const resource = resourceOriginOf(environment, KILO_API_AUDIENCE);
    const gatewayResource = resourceOriginOf(environment, KILO_GATEWAY_AUDIENCE);
    if (resource === null || gatewayResource === null) {
      throw new Error(`No Kilo API or gateway resource origin is registered in ${environment}.`);
    }
    return {
      apiBaseUrl: localTransportBase(resource),
      environment,
      gatewayResource,
      issuer: localIssuer,
      resource,
    };
  }
  const resource = resourceOriginOf(environment, KILO_API_AUDIENCE);
  const gatewayResource = resourceOriginOf(environment, KILO_GATEWAY_AUDIENCE);
  if (resource === null || gatewayResource === null) {
    throw new Error(`No Kilo API or gateway resource origin is registered in ${environment}.`);
  }
  return {
    /* A release build pins its own API origin: the local override never applies here. */
    apiBaseUrl: resource,
    environment,
    gatewayResource,
    issuer: UTS_ENDPOINTS[environment].issuer,
    resource,
  };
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
  // A production bundle never reads the test switch: production is pinned unconditionally.
  if (import.meta.env.MODE === 'production') {
    return false;
  }
  // The local backend E2E build sets this so its unpacked Chrome/Firefox callback is accepted.
  return import.meta.env.VITE_EXTENSION_LOCAL_E2E === '1' || import.meta.env.MODE !== 'e2e';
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
