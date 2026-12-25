import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { expect, it, vi } from 'vitest';

import ProfileLayout from './_layout';

// The authenticated root layout already refreshes user and organizations, and
// reconciles securityAgent lifecycle queries, on foreground regain. The Profile
// layout only owns the reads unique to its stack, while the recovery boundary
// still refetches every prefix the stack's screens read.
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

it('refreshes only profile-specific reads on foreground regain', () => {
  captured.foregroundKeys = undefined;
  captured.recoveryPrefixes = undefined;
  const mounted: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    mounted.current = TestRenderer.create(createElement(ProfileLayout));
  });
  expect(captured.foregroundKeys).toEqual([
    [['personalReviewAgent']],
    [['kiloPass']],
    [['agentProfiles']],
  ]);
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
