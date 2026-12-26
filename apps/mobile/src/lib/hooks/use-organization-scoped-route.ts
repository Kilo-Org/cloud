import { type Href, useLocalSearchParams } from 'expo-router';

import { useLeaveStaleOrganizationScope } from '@/lib/hooks/use-leave-stale-organization-scope';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';
import { normalizeOrgQueryParam } from '@/lib/org-deep-link';

type OrganizationScopedRouteOptions = {
  /** The path that re-opens this screen above the organization hub. */
  path: string;
  /**
   * The query already carried by the screen, without a leading `?`. When set,
   * it stays ahead of the `org` parameter in the rebuilt href.
   */
  query?: string;
};

/**
 * Shared route shell for organization screens that read their scope from the
 * `org` query parameter: normalize the parameter, guard the account the screen
 * was opened under, and rebuild the screen above the hub on a deep link.
 */
export function useOrganizationScopedRoute({
  path,
  query,
}: Readonly<OrganizationScopedRouteOptions>) {
  const { org: rawOrg } = useLocalSearchParams<{ org?: string | string[] }>();
  const orgIdOverride = normalizeOrgQueryParam(rawOrg);
  // A link that names its own organization is a scope the reader asked for and
  // keeps the account it was opened under; the plain route belongs to the
  // active account.
  const stale = useLeaveStaleOrganizationScope({
    namesOwnOrganization: orgIdOverride !== undefined,
  });
  // The rebuilt push is a query string, because the object form drops params
  // (`profile-route-stack.ts`), and a rebuilt screen without its org would
  // fall back to the persisted selection.
  const orgQuery = orgIdOverride !== undefined ? `org=${encodeURIComponent(orgIdOverride)}` : '';
  let self = path;
  if (query === undefined) {
    if (orgQuery.length > 0) {
      self = `${path}?${orgQuery}`;
    }
  } else {
    const orgSuffix = orgQuery.length > 0 ? `&${orgQuery}` : '';
    self = `${path}?${query}${orgSuffix}`;
  }
  useRepairOrganizationRouteStack({ self: self as Href });
  return { orgIdOverride, stale };
}
