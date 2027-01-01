import { normalizeOrgQueryParam } from '@/lib/org-deep-link';

import { providerKeyNewParams } from './provider-key-scope';

export type ProviderKeyNewRoute = ReturnType<typeof providerKeyNewParams.safeParse>;

/**
 * Parse the new-key route and derive a stable identity for its target.
 *
 * A repeated `?org=` arrives as an array and is normalized with
 * `normalizeOrgQueryParam` before parsing, matching every other org route:
 * the first value is used, and an empty or absent first value means no
 * explicit org scope. Keying the form on this identity remounts it when warm
 * navigation changes the target.
 */
export function providerKeyNewRoute(params: Record<string, string | string[]>) {
  const org = normalizeOrgQueryParam(params.org);
  const route = providerKeyNewParams.safeParse({ ...params, org });
  const routeKey = route.success
    ? JSON.stringify([route.data.org ?? null, route.data.provider, route.data.id ?? null])
    : 'invalid';
  return { route, routeKey };
}
