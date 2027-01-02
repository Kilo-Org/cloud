/**
 * The trigger screens' hrefs, so a screen never spells another's path.
 *
 * The organization travels as the `org` query parameter, the same one the spend
 * alerts and organization screens read: absent means the caller's own triggers.
 */

import { type Href } from 'expo-router';

import { encodeRouteSegment } from '@/lib/route-params';

import { triggerScopeQuery } from './trigger-scope';

const TRIGGERS_ROOT = '/(app)/(tabs)/(3_profile)/triggers';

export function triggersListHref(organizationId?: string): Href {
  const query = triggerScopeQuery(organizationId);
  return (query === '' ? TRIGGERS_ROOT : `${TRIGGERS_ROOT}?${query.slice(1)}`) as Href;
}

export function triggerCreateHref(organizationId?: string): Href {
  const query = triggerScopeQuery(organizationId);
  return (query === '' ? `${TRIGGERS_ROOT}/new` : `${TRIGGERS_ROOT}/new?${query.slice(1)}`) as Href;
}

export function triggerDetailHref(triggerId: string, organizationId?: string): Href {
  const path = `${TRIGGERS_ROOT}/${encodeRouteSegment(triggerId)}`;
  const query = triggerScopeQuery(organizationId);
  return (query === '' ? path : `${path}?${query.slice(1)}`) as Href;
}
