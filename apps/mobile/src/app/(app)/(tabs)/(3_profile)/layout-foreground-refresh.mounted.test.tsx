import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { expect, it, vi } from 'vitest';

import ProfileLayout from './_layout';

// The authenticated root layout already refreshes user.getMe and
// organizations.list, and reconciles securityAgent lifecycle queries, on
// foreground regain. The Profile layout refreshes the other user and
// organizations procedures its screens mount, plus the reads unique to its
// stack, while the recovery boundary still refetches every prefix the stack's
// screens read.
const captured = vi.hoisted(() => ({
  foregroundKeys: [] as unknown,
  recoveryPrefixes: undefined as unknown,
}));

vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: (keys: unknown) => {
    captured.foregroundKeys = keys;
  },
}));
vi.mock('@/components/tab-stack-error-boundary', () => ({
  TabStackErrorBoundary: ({
    children,
    queryPrefixes,
  }: {
    children: ReactElement;
    queryPrefixes: unknown;
  }) => {
    captured.recoveryPrefixes = queryPrefixes;
    return children;
  },
}));
vi.mock('@/components/app-screen-layout', () => ({ appSceneLayout: () => null }));
vi.mock('@/lib/tab-switch-input-gate', () => ({ settleTabSwitchInput: () => undefined }));
vi.mock('expo-router', () => ({
  Stack: Object.assign(() => null, {
    Screen: () => null,
  }),
  useFocusEffect: () => undefined,
}));

it('refreshes profile reads without duplicating the app-wide prefixes', () => {
  captured.foregroundKeys = undefined;
  captured.recoveryPrefixes = undefined;
  const mounted: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    mounted.current = TestRenderer.create(createElement(ProfileLayout));
  });
  const foregroundKeys = captured.foregroundKeys;
  expect(foregroundKeys).toEqual([
    [['user', 'getAuthProviders']],
    [['user', 'getContextBalance']],
    [['user', 'getCreditBlocks']],
    [['user', 'getCreditGrantHistory']],
    [['user', 'getCreditPurchaseHistory']],
    [['user', 'getMyPushTokens']],
    [['user', 'getNotificationHistory']],
    [['user', 'getNotificationPreferences']],
    [['user', 'getPasskeys']],
    [['user', 'getProfileLinks']],
    [['organizations', 'withMembers']],
    [['organizations', 'kiloPass', 'summary']],
    [['organizations', 'usageStats']],
    [['organizations', 'subscription', 'get']],
    [['organizations', 'seats']],
    [['organizations', 'autoTopUp', 'getConfig']],
    [['organizations', 'requestLogs', 'list']],
    [['organizations', 'getCreditBlocks']],
    [['organizations', 'groups', 'get']],
    [['organizations', 'groups', 'list']],
    [['organizations', 'modes', 'list']],
    [['organizations', 'guardrails', 'get']],
    [['organizations', 'settings', 'listAvailableModels']],
    [['organizations', 'settings', 'getGatewaySettings']],
    [['organizations', 'cloudAgentNext', 'listGitHubRepositories']],
    [['organizations', 'cloudAgentNext', 'listGitLabRepositories']],
    [['personalReviewAgent']],
    [['kiloPass']],
    [['agentProfiles']],
  ]);
  // The root app-wide freshness mount and the security lifecycle listener own
  // these, so the Profile tab must not invalidate them a second time.
  expect(foregroundKeys).not.toContainEqual([['user']]);
  expect(foregroundKeys).not.toContainEqual([['organizations']]);
  expect(foregroundKeys).not.toContainEqual([['user', 'getMe']]);
  expect(foregroundKeys).not.toContainEqual([['organizations', 'list']]);
  expect(foregroundKeys).not.toContainEqual([['securityAgent']]);
  expect(captured.recoveryPrefixes).toEqual([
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
  ]);
  act(() => {
    mounted.current?.unmount();
  });
});
