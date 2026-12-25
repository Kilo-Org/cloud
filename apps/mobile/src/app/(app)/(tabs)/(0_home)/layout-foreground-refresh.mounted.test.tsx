import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { expect, it, vi } from 'vitest';

import HomeLayout from './_layout';

// The layout owns the briefing card's foreground freshness while the live sync
// mount owns active-session refreshes. The briefing card keeps its query
// mounted for the life of the tab, so the briefing prefix has to be invalidated
// on refocus and app-foreground edges even when its cached list is empty.
const foregroundRefreshCalls = vi.hoisted(() => ({ keys: [] as unknown[] }));

vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: (keys: unknown) => {
    foregroundRefreshCalls.keys.push(keys);
  },
}));
vi.mock('@/components/tab-stack-error-boundary', () => ({
  TabStackErrorBoundary: ({ children }: { children: ReactElement }) => children,
}));
vi.mock('@/components/app-screen-layout', () => ({ appSceneLayout: () => null }));
vi.mock('@/lib/tab-switch-input-gate', () => ({ settleTabSwitchInput: () => undefined }));
vi.mock('expo-router', () => ({
  Stack: Object.assign(() => null, {
    Screen: () => null,
  }),
  useFocusEffect: () => undefined,
}));

it('refreshes only the briefing queries when the Home tab regains foreground', () => {
  foregroundRefreshCalls.keys.length = 0;
  const mounted: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    mounted.current = TestRenderer.create(createElement(HomeLayout));
  });
  expect(foregroundRefreshCalls.keys.at(-1)).toEqual([[['agentBriefing']]]);
  expect(JSON.stringify(foregroundRefreshCalls.keys)).not.toContain('activeSessions');
  act(() => {
    mounted.current?.unmount();
  });
});
