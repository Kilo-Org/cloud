/**
 * The cloud environments list href, so a screen never spells the path.
 *
 * The organization travels as the `org` query parameter, the same one the
 * triggers and organization screens read: absent means the caller's own
 * environments.
 */

import { type Href } from 'expo-router';

const ENVIRONMENTS_ROOT = '/(app)/(tabs)/(3_profile)/environments';

export function environmentsListHref(organizationId?: string | null): Href {
  return (
    organizationId == null || organizationId === ''
      ? ENVIRONMENTS_ROOT
      : `${ENVIRONMENTS_ROOT}?org=${encodeURIComponent(organizationId)}`
  ) as Href;
}
