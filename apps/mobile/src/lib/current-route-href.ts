import { SYSTEM_SEARCH_MOVED_HREF_PREFIXES } from '../../modules/kilo-system-search/src/system-search-contract';

// Persisted navigation survives app upgrades; these retired route groups must still resolve, each
// pair naming the retired path first and the path the screen has now second.
const MOVED_ROUTE_PREFIXES: readonly (readonly [string, string])[] = [
  ['/(app)/(tabs)/(3_profile)/code-reviewer', '/(app)/code-reviewer'],
  ...SYSTEM_SEARCH_MOVED_HREF_PREFIXES,
  ['/(app)/(tabs)/(3_profile)/notifications', '/(app)/notifications'],
  ['/(app)/device-sessions', '/(app)/(tabs)/(3_profile)/device-sessions'],
];

export function currentRouteHref(href: string): string {
  for (const [from, to] of MOVED_ROUTE_PREFIXES) {
    if (href === from || href.startsWith(`${from}/`) || href.startsWith(`${from}?`)) {
      return `${to}${href.slice(from.length)}`;
    }
  }
  return href;
}
