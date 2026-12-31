import { partialMatchKey, useQueryClient } from '@tanstack/react-query';
import { Stack } from 'expo-router';
import { useCallback } from 'react';
import { appSceneLayout } from '@/components/app-screen-layout';

import { TabStackErrorBoundary } from '@/components/tab-stack-error-boundary';
import { getProfileRouteNames } from '@/lib/profile-agent-navigation';
import { profileStackRepairScreenOptions, TRIGGER_ROUTE_NAMES } from '@/lib/profile-route-stack';
import { settleTabSwitchInput } from '@/lib/tab-switch-input-gate';

import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import {
  ORGANIZATION_INVOICES_QUERY_KEY,
  PERSONAL_INVOICES_QUERY_KEY,
} from '@/lib/invoices-query-key';

export const unstable_settings = {
  // The anchor a `withAnchor` navigation into this stack starts from: the tab
  // root. Expo Router loads it beneath a target opened from outside the stack,
  // so Back pops to the Profile tab root instead of leaving the tab.
  anchor: 'index',
  // This stack carries `TabStackErrorBoundary`, whose fallback keeps the tab's
  // own header and refetches this tab's reads. Opt out of the authenticated
  // stack's screen boundary, which would otherwise catch a tab screen's throw
  // first and take that recovery over.
  screenErrorBoundary: null,
};

/**
 * Every read the screens under this stack render, keyed once. A render throw can
 * come from any of their payloads, and the crashed screen is unmounted by the
 * time Retry runs, so the recovery evicts inactive entries under each prefix
 * and refreshes only active reads (reconciling page one for infinite queries)
 * instead of rebuilding the payload that broke the render. The same table
 * defines the route's render-recovery scope and, for the roots marked for
 * foreground freshness, the layout's foreground refresh.
 */
const PROFILE_QUERY_ROOTS: readonly {
  queryKey: readonly unknown[];
  foregroundRefresh: boolean;
}[] = [
  { queryKey: [['user']], foregroundRefresh: true },
  { queryKey: [['organizations']], foregroundRefresh: true },
  { queryKey: [['kiloPass']], foregroundRefresh: true },
  { queryKey: [['codingPlans']], foregroundRefresh: false },
  { queryKey: [['agentProfiles']], foregroundRefresh: true },
  { queryKey: [['personalReviewAgent']], foregroundRefresh: true },
  { queryKey: [['securityAgent']], foregroundRefresh: false },
  { queryKey: [['codeReviews']], foregroundRefresh: false },
  { queryKey: [['reviewMemory']], foregroundRefresh: false },
  { queryKey: [['spendAlerts']], foregroundRefresh: false },
  { queryKey: [['cloudAgentNext']], foregroundRefresh: false },
  { queryKey: [['cloudEnvironments']], foregroundRefresh: false },
  { queryKey: [['webhookTriggers']], foregroundRefresh: false },
  { queryKey: [['moderation']], foregroundRefresh: false },
  { queryKey: [['userExports']], foregroundRefresh: false },
  { queryKey: [['byok']], foregroundRefresh: false },
  { queryKey: [['platformIntegrations']], foregroundRefresh: false },
  { queryKey: [['githubApps']], foregroundRefresh: false },
  { queryKey: [['usageAnalytics']], foregroundRefresh: false },
  { queryKey: [['computeBilling']], foregroundRefresh: false },
  { queryKey: [['models']], foregroundRefresh: false },
];

/** The render-recovery scope covers every profile query root. */
const PROFILE_STACK_QUERY_PREFIXES: readonly (readonly unknown[])[] = PROFILE_QUERY_ROOTS.map(
  root => root.queryKey
);

/** The reads the profile tree declares for foreground freshness. */
const PROFILE_FOREGROUND_REFRESH_KEYS: readonly (readonly unknown[])[] = PROFILE_QUERY_ROOTS.filter(
  root => root.foregroundRefresh
).map(root => root.queryKey);

/**
 * The pass state is refreshed only when stale, so a fresh card does not hit
 * Postgres and the Stripe subscription lookup on every foreground regain.
 */
const KILO_PASS_STATE_QUERY_KEY: readonly unknown[] = [['kiloPass', 'getState']];

/**
 * Infinite queries and coalesced security reads owned by nested screens, kept
 * out of the layout's prefix invalidation so a foreground regain does not
 * refetch every retained page. They stay in the layout's recovery scope.
 */
const PROFILE_FOREGROUND_REFRESH_EXCLUDE: readonly (readonly unknown[])[] = [
  [['user', 'getNotificationHistory']],
  [['user', 'getCreditDeductionHistory']],
  [['user', 'getCreditPurchaseHistory']],
  PERSONAL_INVOICES_QUERY_KEY,
  [['organizations', 'creditTransactionsPage']],
  ORGANIZATION_INVOICES_QUERY_KEY,
  [['organizations', 'groups', 'searchMembers']],
  [['organizations', 'securityAgent']],
  [['kiloPass', 'getBillingHistory']],
  [['kiloPass', 'getCreditHistory']],
  [['kiloPass', 'getState']],
];

export default function ProfileLayout() {
  const queryClient = useQueryClient();
  // The security lifecycle owns coalesced securityAgent refreshes, so they are
  // not refreshed here. Infinite queries under these prefixes reconcile
  // their own page one on foreground and focus regain, so they are excluded
  // too. The user and organizations prefixes stay: the profile tree renders
  // reads under them (auth providers, credits, profile links, passkeys,
  // notification preferences and organization screens) that declare no
  // foreground refresh of their own. The pass state is refreshed only while
  // stale and without cancelling an in-flight read.
  const refreshProfileQueries = useCallback(async () => {
    const invalidations = PROFILE_FOREGROUND_REFRESH_KEYS.map(queryKey =>
      queryClient.invalidateQueries({
        queryKey,
        predicate: (query: { queryKey: readonly unknown[] }) =>
          !PROFILE_FOREGROUND_REFRESH_EXCLUDE.some(excluded =>
            partialMatchKey(query.queryKey, excluded)
          ),
      })
    );
    await Promise.all([
      ...invalidations,
      queryClient.refetchQueries(
        { queryKey: KILO_PASS_STATE_QUERY_KEY, type: 'active', stale: true },
        { cancelRefetch: false }
      ),
    ]);
  }, [queryClient]);
  useRouteForegroundRefresh(PROFILE_FOREGROUND_REFRESH_KEYS, {
    excludeQueryKeys: PROFILE_FOREGROUND_REFRESH_EXCLUDE,
    onRefresh: refreshProfileQueries,
  });
  // A render throw anywhere in the stack degrades to the tab's own retryable
  // error state: the tabs layout above owns the bar, so it and every other tab
  // survive instead of the root error screen replacing the app and resetting
  // navigation to Home.
  return (
    <TabStackErrorBoundary
      titleKey="common.profile"
      subsystem="profile"
      queryPrefixes={PROFILE_STACK_QUERY_PREFIXES}
    >
      <Stack
        // A blurred tab keeps its state but stops its effects, timers and
        // queries. The tabs navigator cannot: its screens are groups, and the
        // router wraps only route nodes.
        activityEnabled={1}
        screenLayout={appSceneLayout}
        screenOptions={{ headerShown: false }}
        // A push or a pop moves a screen that is still the touch target until
        // the transition ends, so that is where the input window can close for
        // a same-tab press.
        screenListeners={{ transitionEnd: settleTabSwitchInput }}
      >
        {/* The profile tree's screens land without a transition when the stack
            repair pushes them (`profile-route-stack.ts`), so a profile link
            opened without its parents does not slide the rebuilt screens past
            the reader. The trigger screens make the same moves
            (`use-repair-trigger-route-stack.ts`), so they read the same
            parameter. */}
        {getProfileRouteNames('profileTab').map(name => (
          <Stack.Screen key={name} name={name} options={profileStackRepairScreenOptions} />
        ))}
        {TRIGGER_ROUTE_NAMES.map(name => (
          <Stack.Screen key={name} name={name} options={profileStackRepairScreenOptions} />
        ))}
      </Stack>
    </TabStackErrorBoundary>
  );
}
