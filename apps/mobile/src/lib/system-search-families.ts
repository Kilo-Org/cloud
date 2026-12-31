/**
 * The route families the phone's own search indexes, as the app href prefixes
 * and the `kiloapp://` link shapes that name them.
 *
 * Pure and dependency-free on purpose: `deep-link-launch.ts` reads
 * `isSystemSearchFamilyLink` at module scope, where importing a document
 * builder would pull React Native into the pending slot's unit-test graph.
 * `system-search-entries.ts` owns the id patterns and the builders and imports
 * the prefixes from here, so the two views of "an indexed route" cannot drift.
 */
import { currentRouteHref } from './current-route-href';

/** The in-app route prefix of each indexed family, in read-back order. */
export const SESSION_HREF_PREFIX = '/(app)/agent-chat/';
export const PULL_REQUEST_HREF_PREFIX = '/(app)/pr-review/';
export const FINDING_HREF_PREFIX = '/(app)/security-agent/';

function isIndexedHref(href: string): boolean {
  return (
    href.startsWith(SESSION_HREF_PREFIX) ||
    href.startsWith(PULL_REQUEST_HREF_PREFIX) ||
    href.startsWith(FINDING_HREF_PREFIX)
  );
}

/** An indexed id at the route the app shows today, through the shared moved-route table. */
export function canonicalSystemSearchId(id: string): string {
  const canonical = currentRouteHref(id);
  return isIndexedHref(canonical) ? canonical : id;
}

/** The app-scheme prefix every deeplink carries. */
export const APP_SCHEME = 'kiloapp://';

/** Whether a raw link carries the app scheme. A scheme has no case, so the OS can deliver any. */
export function hasAppScheme(url: string): boolean {
  return url.slice(0, APP_SCHEME.length).toLowerCase() === APP_SCHEME;
}

/** The group segment a deeplink drops: `(app)`. */
const APP_GROUP_PREFIX = '/(app)/';

/** An in-app href with the app-internal group segment dropped. */
export function deeplinkPathFromHref(href: string): string {
  return href.slice(APP_GROUP_PREFIX.length);
}

/** The deeplink path of each indexed family, in the id order. */
export const INDEXED_LINK_PREFIXES: readonly string[] = [
  deeplinkPathFromHref(SESSION_HREF_PREFIX),
  deeplinkPathFromHref(PULL_REQUEST_HREF_PREFIX),
  deeplinkPathFromHref(FINDING_HREF_PREFIX),
];

/**
 * Whether a raw app-scheme URL names one of the families the phone's own
 * search indexes.
 *
 * Android delivers a tap on an indexed result as the entry's `kiloapp://`
 * link, so the app scheme is the transport a system-search result arrives on:
 * an app-scheme URL that names an indexed family is the identifier of a result
 * the app itself indexed, and it belongs to the session that indexed it, not
 * to whichever account happens to be signed in when it opens.
 */
export function isSystemSearchFamilyLink(url: string): boolean {
  if (!hasAppScheme(url)) {
    return false;
  }
  const path = url.slice(APP_SCHEME.length).replace(/^\/+/, '');
  // An id indexed before its family moved is still delivered at its old route.
  return (
    INDEXED_LINK_PREFIXES.some(prefix => path.startsWith(prefix)) ||
    isIndexedHref(currentRouteHref(`/${path}`))
  );
}
