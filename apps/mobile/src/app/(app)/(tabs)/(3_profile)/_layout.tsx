import { Stack } from 'expo-router';
import { appSceneLayout } from '@/components/app-screen-layout';

import { TabStackErrorBoundary } from '@/components/tab-stack-error-boundary';
import { getProfileRouteNames } from '@/lib/profile-agent-navigation';
import { profileStackRepairScreenOptions } from '@/lib/profile-route-stack';
import { settleTabSwitchInput } from '@/lib/tab-switch-input-gate';

import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';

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
 * The reads the screens under this stack render. A render throw can come from
 * any of their payloads, and the crashed screen is unmounted by the time Retry
 * runs, so the recovery evicts inactive entries under each prefix and refreshes
 * only active reads (reconciling page one for infinite queries) instead of
 * rebuilding the payload that broke the render. The list is every tRPC root the
 * stack's screens read: the tab itself (user,
 * organizations, the pass and agent-profile reads) plus the code-reviewer,
 * profile-management (including its GitHub and GitLab repository reads),
 * security-agent, spend-alert and Cloud Agent trigger screens.
 */
const PROFILE_STACK_QUERY_PREFIXES: readonly (readonly unknown[])[] = [
  [['user']],
  [['organizations']],
  [['kiloPass']],
  [['codingPlans']],
  [['agentProfiles']],
  [['personalReviewAgent']],
  [['securityAgent']],
  [['codeReviews']],
  [['reviewMemory']],
  [['spendAlerts']],
  [['cloudAgentNext']],
  [['cloudEnvironments']],
  [['webhookTriggers']],
];

/**
 * The non-paginated organization reads the screens under this stack render:
 * the profile tab's organization rows and balance, the organization hub,
 * billing, members, groups, modes, guardrails, model access, request logs, the
 * credits card and the profile repository pickers. Organization sub-screens own
 * the paginated organization reads (credit activity, invoices) so this stack
 * layout never replays every retained page on foreground or focus regain.
 */
const PROFILE_ORGANIZATION_REFRESH_KEYS: readonly (readonly unknown[])[] = [
  [['organizations', 'list']],
  [['organizations', 'withMembers']],
  [['organizations', 'usageStats']],
  [['organizations', 'kiloPass', 'summary']],
  [['organizations', 'subscription', 'get']],
  [['organizations', 'seats']],
  [['organizations', 'autoTopUp', 'getConfig']],
  [['organizations', 'getCreditBlocks']],
  [['organizations', 'groups', 'list']],
  [['organizations', 'groups', 'get']],
  [['organizations', 'modes', 'list']],
  [['organizations', 'guardrails', 'get']],
  [['organizations', 'settings', 'listAvailableModels']],
  [['organizations', 'settings', 'getGatewaySettings']],
  [['organizations', 'requestLogs', 'list']],
  [['organizations', 'cloudAgentNext', 'listGitHubRepositories']],
  [['organizations', 'cloudAgentNext', 'listGitLabRepositories']],
];

export default function ProfileLayout() {
  useRouteForegroundRefresh([
    [['user']],
    ...PROFILE_ORGANIZATION_REFRESH_KEYS,
    [['personalReviewAgent']],
    [['securityAgent']],
    [['kiloPass']],
    [['agentProfiles']],
  ]);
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
        {['triggers/index', 'triggers/new', 'triggers/[trigger-id]'].map(name => (
          <Stack.Screen key={name} name={name} options={profileStackRepairScreenOptions} />
        ))}
      </Stack>
    </TabStackErrorBoundary>
  );
}
