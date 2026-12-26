/**
 * Canonical definitions for the app's pre-app and flow-control gate routes.
 *
 * These paths own their screen transiently: the bootstrap gates (consent,
 * force update), the post-sign-in tour/onboarding, and the picker that rides
 * an RTL language reload. Route recording, cold-start restore filtering, root
 * bootstrap gating, and tour suppression all read this module so a route
 * rename or addition has one definition to update.
 */

/** The leaf paths of every gate and flow-control route. */
export const GATE_ROUTE_PATHS = [
  '/consent',
  '/consent-details',
  '/force-update',
  '/onboarding',
  '/tour',
  '/kilo-pass',
] as const;

/** The pre-app consent gate routes. */
export const CONSENT_ROUTE_PATHS = ['/consent', '/consent-details'] as const;

const FORCE_UPDATE_ROUTE_PATH = '/force-update';
const TOUR_ROUTE_PATH = '/tour';

/** Navigation targets for the bootstrap gates and the first-sign-in tour. */
export const FORCE_UPDATE_ROUTE_HREF = FORCE_UPDATE_ROUTE_PATH;
export const CONSENT_ROUTE_HREF = '/(app)/consent';
export const CONSENT_DETAILS_ROUTE_HREF = '/(app)/consent-details';
export const TOUR_ROUTE_HREF = '/(app)/tour';

const GATE_ROUTE_PATH_SET: ReadonlySet<string> = new Set(GATE_ROUTE_PATHS);
const CONSENT_ROUTE_PATH_SET: ReadonlySet<string> = new Set(CONSENT_ROUTE_PATHS);

/** The group-free leaf path of a route or href (`/(app)/a/b?x=1` -> `/a/b`). */
function leafPath(pathOrHref: string): string {
  const queryStart = pathOrHref.indexOf('?');
  const path = queryStart === -1 ? pathOrHref : pathOrHref.slice(0, queryStart);
  const parts = path.split('/').filter(part => part.length > 0 && !part.startsWith('('));
  return `/${parts.join('/')}`;
}

/** Whether a pathname or href names any gate or flow-control route. */
export function isGateRoutePath(pathOrHref: string): boolean {
  return GATE_ROUTE_PATH_SET.has(leafPath(pathOrHref));
}

/** Whether a pathname or href names the pre-app consent gate or its details. */
export function isConsentRoutePath(pathOrHref: string): boolean {
  return CONSENT_ROUTE_PATH_SET.has(leafPath(pathOrHref));
}

/** Whether a pathname or href names the first-sign-in tour. */
export function isTourRoutePath(pathOrHref: string): boolean {
  return leafPath(pathOrHref) === TOUR_ROUTE_PATH;
}

/** Whether the root layout's segments are on the force-update gate. */
export function isForceUpdateRoute(segments: readonly string[]): boolean {
  return segments[0] === FORCE_UPDATE_ROUTE_PATH.slice(1);
}
