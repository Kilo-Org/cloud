import { type Href } from 'expo-router';

import { encodeRouteSegment } from '@/lib/route-params';

/**
 * The Profile tab's root route: the first screen of the tab's Stack, and the
 * destination a header's Back lands on when a screen in that tab opens with no
 * history to pop, as a restored route can.
 */
export const PROFILE_TAB_HREF = '/(app)/(tabs)/(3_profile)' as Href;

/**
 * The personal credit-history screen in the Profile tab's Stack: where a store
 * purchase's receipt lives, for callers that route to it (`credits-links`, the
 * personal invoices empty state).
 */
export const CREDIT_HISTORY_HREF = '/(app)/(tabs)/(3_profile)/credit-history' as Href;

/**
 * The Coding Plans subscription list in the Profile tab's Stack. The list is
 * read-only: it shows owned subscriptions and leaves purchase and cancellation
 * to the web billing surface.
 */
export const CODING_PLANS_HREF = '/(app)/(tabs)/(3_profile)/coding-plans' as Href;

/**
 * A Coding Plan subscription's read-only detail screen in the Profile tab's
 * Stack. The subscription id rides as a query parameter so a single screen
 * reads the plan, its provider-reported quota, and its credit billing history.
 */
export function codingPlanDetailHref(subscriptionId: string): Href {
  return `/(app)/(tabs)/(3_profile)/coding-plan-detail?subscriptionId=${encodeRouteSegment(subscriptionId)}` as Href;
}

/**
 * The Connected services screen in the Profile tab's Stack, where a person
 * connects the GitHub or GitLab account that lists repositories. The scope
 * rides as `org`, so an empty state opened in an organization's scope lands on
 * that organization's services instead of the personal ones.
 */
export function connectedServicesHref(organizationId?: string): Href {
  return (
    organizationId === undefined
      ? '/(app)/(tabs)/(3_profile)/integrations'
      : `/(app)/(tabs)/(3_profile)/integrations?org=${organizationId}`
  ) as Href;
}
