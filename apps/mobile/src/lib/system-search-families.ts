/**
 * The route families the phone's own search indexes, as the app href prefixes
 * and the `kiloapp://` link shapes that name them.
 *
 * Pure and dependency-free on purpose: `deep-link-launch.ts` reads
 * `isSystemSearchFamilyLink` at module scope, where importing a document
 * builder would pull React Native into the pending slot's unit-test graph.
 * `system-search-entries.ts` owns the id patterns and the builders and imports
 * the prefixes from here. The route scheme, group prefix, family prefixes, and
 * moved-route mappings come from `system-search-contract.json`, the shared
 * source of truth the Android build also generates its Kotlin constants from.
 */

import SYSTEM_SEARCH_CONTRACT from '../../modules/kilo-system-search/system-search-contract.json';

/** The in-app route prefix of each indexed family, in read-back order. */
export const SESSION_HREF_PREFIX = SYSTEM_SEARCH_CONTRACT.hrefPrefixes.session;
export const PULL_REQUEST_HREF_PREFIX = SYSTEM_SEARCH_CONTRACT.hrefPrefixes.pullRequest;
export const FINDING_HREF_PREFIX = SYSTEM_SEARCH_CONTRACT.hrefPrefixes.finding;

/**
 * Prefixes of ids the app indexed before a family's route moved. The OS keeps
 * an entry until the app removes it, and a result picked before the next sync
 * is handed back as the id it was indexed with, so an older id must still name
 * the screen it points at now.
 */
const MOVED_HREF_PREFIXES: readonly (readonly [string, string])[] =
  SYSTEM_SEARCH_CONTRACT.movedHrefPrefixes.map(([from, to]) => {
    if (from === undefined || to === undefined) {
      throw new Error('Invalid system-search route contract');
    }
    return [from, to] as const;
  });

/** An indexed id at the route the app shows today. */
export function canonicalSystemSearchId(id: string): string {
  for (const [from, to] of MOVED_HREF_PREFIXES) {
    if (id.startsWith(from)) {
      return `${to}${id.slice(from.length)}`;
    }
  }
  return id;
}

/** The app-scheme prefix every deeplink carries. */
export const APP_SCHEME = SYSTEM_SEARCH_CONTRACT.appScheme;

/** Whether a raw link carries the app scheme. A scheme has no case, so the OS can deliver any. */
export function hasAppScheme(url: string): boolean {
  return url.slice(0, APP_SCHEME.length).toLowerCase() === APP_SCHEME;
}

/** The group segment a deeplink drops: `(app)`. */
const APP_GROUP_PREFIX = SYSTEM_SEARCH_CONTRACT.appGroupPrefix;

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
    MOVED_HREF_PREFIXES.some(([from]) => `/${path}`.startsWith(from))
  );
}
