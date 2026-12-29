import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import CodingPlanDetailFixtureRoute from './coding-plan-detail-fixture';

const params = vi.hoisted((): { state?: string | string[] } => ({}));

vi.mock('expo-router', () => ({
  Redirect: 'Redirect',
  useLocalSearchParams: () => params,
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  View: 'View',
}));

vi.mock('@/components/coding-plans/coding-plan-detail-screen', () => ({
  CodingPlanDetailScreen: 'CodingPlanDetailScreen',
}));
vi.mock('@/components/coding-plans/coding-plan-usage', () => ({
  CodingPlanUsageView: 'CodingPlanUsageView',
}));
vi.mock('@/components/coding-plans/coding-plans-screen', () => ({
  CodingPlansListView: 'CodingPlansListView',
}));
vi.mock('@/lib/trpc', () => ({
  TRPCProvider: ({ children }: { children?: ReactNode }) =>
    createElement('TRPCProvider', null, children),
}));

let mounted: ReactTestRenderer | undefined = undefined;

function mount() {
  act(() => {
    mounted = TestRenderer.create(<CodingPlanDetailFixtureRoute />);
  });
  if (!mounted) {
    throw new Error('coding plan detail fixture route did not mount');
  }
  return mounted;
}

beforeEach(() => {
  params.state = undefined;
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  vi.unstubAllGlobals();
});

describe('coding plan detail fixture route', () => {
  it.each([
    undefined,
    'happy',
    'low-quota',
    'empty-history',
    'loading',
    'error',
    'history-error',
    'unrecognized',
  ])('redirects release builds to login for state %s without mounting the fixture', state => {
    vi.stubGlobal('__DEV__', false);
    params.state = state;

    const renderer = mount();

    expect(renderer.root.findByType('Redirect').props.href).toBe('/(auth)/login');
    expect(renderer.root.findAllByType('CodingPlanDetailScreen')).toEqual([]);
  });

  it.each(['happy', 'low-quota', 'empty-history', 'loading', 'error', 'history-error'] as const)(
    'forwards the %s development state to the fixture',
    state => {
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findAllByType('Redirect')).toEqual([]);
      expect(renderer.root.findByType('CodingPlanDetailScreen').props.subscriptionId).toBe(
        '00000000-0000-4000-8000-000000000001'
      );
    }
  );

  it.each([undefined, '', 'unrecognized', ['happy', 'error'] as string[]])(
    'falls back to the happy fixture for state %s in development',
    state => {
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findAllByType('Redirect')).toEqual([]);
      expect(renderer.root.findByType('CodingPlanDetailScreen')).toBeDefined();
    }
  );
});
