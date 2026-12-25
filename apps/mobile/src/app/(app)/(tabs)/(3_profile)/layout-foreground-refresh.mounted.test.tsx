import { QueryClient } from '@tanstack/react-query';
import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { expect, it, vi } from 'vitest';

import ProfileLayout from './_layout';

// The layout owns the profile stack's foreground freshness. Its organization
// refresh must cover the stack's non-paged reads without matching the paged
// lists each screen refreshes for itself.
type ForegroundRefreshCall = {
  keys: readonly (readonly unknown[])[];
  options?: { recoveryScope?: boolean; reconcileFirstPage?: boolean };
};

const foregroundRefreshCalls = vi.hoisted(() => ({
  calls: [] as ForegroundRefreshCall[],
}));

vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: (
    keys: ForegroundRefreshCall['keys'],
    options?: ForegroundRefreshCall['options']
  ) => {
    foregroundRefreshCalls.calls.push({ keys, options });
  },
}));
vi.mock('@/components/tab-stack-error-boundary', () => ({
  TabStackErrorBoundary: ({ children }: { children: ReactElement }) => children,
}));
vi.mock('@/components/app-screen-layout', () => ({ appSceneLayout: () => null }));
vi.mock('@/lib/tab-switch-input-gate', () => ({ settleTabSwitchInput: () => undefined }));
vi.mock('expo-router', () => ({
  Stack: Object.assign(({ children }: { children?: ReactElement }) => children ?? null, {
    Screen: () => null,
  }),
}));

function registeredCalls(): ForegroundRefreshCall[] {
  foregroundRefreshCalls.calls.length = 0;
  const mounted: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    mounted.current = TestRenderer.create(createElement(ProfileLayout));
  });
  const calls = [...foregroundRefreshCalls.calls];
  act(() => {
    mounted.current?.unmount();
  });
  if (calls.length === 0) {
    throw new Error('foreground refresh keys not registered');
  }
  return calls;
}

const tRPCQueryKey = (path: string[]) =>
  [path, { input: { organizationId: 'org-1' }, type: 'query' }] as const;

it('refreshes non-paged organization reads instead of the whole organizations prefix', () => {
  const calls = registeredCalls();
  const main = calls.find(call => call.options?.reconcileFirstPage !== true);
  const reconcile = calls.find(call => call.options?.reconcileFirstPage === true);
  if (!main || !reconcile) {
    throw new Error('expected main and reconcile foreground refresh registrations');
  }

  expect(main.options).toBeUndefined();
  expect(reconcile.keys).toEqual([[['organizations', 'creditTransactionsPage']]]);
  expect(reconcile.options).toEqual({ reconcileFirstPage: true, recoveryScope: false });
  expect(main.keys).not.toContainEqual([['organizations']]);
  const organizationPaths = main.keys.flatMap(key => {
    const path = key[0];
    return Array.isArray(path) && path[0] === 'organizations' ? [path.slice(1)] : [];
  });
  expect(organizationPaths).not.toContainEqual(['creditTransactionsPage']);
  expect(organizationPaths).not.toContainEqual(['invoicesPage']);
  expect(organizationPaths).toContainEqual(['list']);
  expect(organizationPaths).toContainEqual(['withMembers']);
  expect(organizationPaths).toContainEqual(['usageStats']);
});

it('does not invalidate the paged organization queries when registered keys refresh', async () => {
  const calls = registeredCalls();
  const nonReconcileKeys = calls
    .filter(call => call.options?.reconcileFirstPage !== true)
    .flatMap(call => call.keys);
  const reconcilePrefix = calls.find(call => call.options?.reconcileFirstPage === true)?.keys[0];
  if (!reconcilePrefix) {
    throw new Error('credit transactions reconcile not registered');
  }
  const queryClient = new QueryClient();
  const creditTransactionsKey = tRPCQueryKey(['organizations', 'creditTransactionsPage']);
  const invoicesKey = tRPCQueryKey(['organizations', 'invoicesPage']);
  const siblingKeys = [
    ['organizations', 'list'],
    ['organizations', 'getCreditBlocks'],
    ['organizations', 'withMembers'],
    ['organizations', 'kiloPass', 'summary'],
    ['organizations', 'usageStats'],
    ['organizations', 'subscription', 'get'],
    ['organizations', 'seats'],
    ['organizations', 'autoTopUp', 'getConfig'],
    ['organizations', 'groups', 'list'],
    ['organizations', 'modes', 'list'],
    ['organizations', 'guardrails', 'get'],
    ['organizations', 'settings', 'listAvailableModels'],
    ['organizations', 'settings', 'getGatewaySettings'],
    ['organizations', 'requestLogs', 'list'],
    ['organizations', 'cloudAgentNext', 'listGitHubRepositories'],
    ['organizations', 'reviewAgent', 'getGitHubStatus'],
    ['organizations', 'securityAgent', 'getConfig'],
    ['organizations', 'bitbucket', 'getStatus'],
  ].map(path => tRPCQueryKey(path));

  queryClient.setQueryData(creditTransactionsKey, { pages: [], pageParams: [] });
  queryClient.setQueryData(invoicesKey, { pages: [], pageParams: [] });
  for (const key of siblingKeys) {
    queryClient.setQueryData(key, { marker: key[0].join('.') });
  }

  await Promise.all(nonReconcileKeys.map(queryKey => queryClient.invalidateQueries({ queryKey })));

  expect(queryClient.getQueryState(creditTransactionsKey)?.isInvalidated).not.toBe(true);
  expect(
    queryClient
      .getQueryCache()
      .findAll({ queryKey: reconcilePrefix })
      .map(query => query.queryKey)
  ).toEqual([creditTransactionsKey]);
  expect(queryClient.getQueryState(invoicesKey)?.isInvalidated).not.toBe(true);
  for (const key of siblingKeys) {
    expect(queryClient.getQueryState(key)?.isInvalidated, key[0].join('.')).toBe(true);
  }
});
