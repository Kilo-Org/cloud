import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import CodingPlansFixtureRoute from './coding-plans-fixture';

const params = vi.hoisted((): { state?: string | string[] } => ({}));

vi.mock('expo-router', () => ({
  Redirect: 'Redirect',
  useLocalSearchParams: () => params,
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  View: 'View',
}));

vi.mock('@/components/coding-plans/coding-plans-screen', () => ({
  CodingPlansListView: 'CodingPlansListView',
}));
vi.mock('@/components/coding-plans/coding-plan-usage', () => ({
  CodingPlanUsageView: 'CodingPlanUsageView',
}));
vi.mock('@/components/coding-plans/coding-plan-detail-screen', () => ({
  CodingPlanDetailScreen: 'CodingPlanDetailScreen',
}));
vi.mock('@/lib/trpc', () => ({ TRPCProvider: 'TRPCProvider' }));

let mounted: ReactTestRenderer | undefined = undefined;

function mount() {
  act(() => {
    mounted = TestRenderer.create(<CodingPlansFixtureRoute />);
  });
  if (!mounted) {
    throw new Error('coding plans fixture route did not mount');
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

describe('coding plans fixture route', () => {
  it.each([undefined, 'happy', 'empty', 'unrecognized'])(
    'redirects release builds to login for state %s without mounting the fixture',
    state => {
      vi.stubGlobal('__DEV__', false);
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findByType('Redirect').props.href).toBe('/(auth)/login');
      expect(renderer.root.findAllByType('CodingPlansListView')).toEqual([]);
    }
  );

  it.each([
    ['happy', 'rows'],
    ['empty', 'empty'],
    ['loading', 'loading'],
    ['error', 'error'],
  ] as const)('forwards the %s development state to the fixture as %s', (state, kind) => {
    params.state = state;

    const renderer = mount();

    expect(renderer.root.findAllByType('Redirect')).toEqual([]);
    expect(renderer.root.findByType('CodingPlansListView').props.state).toMatchObject({ kind });
  });

  it.each([undefined, '', 'unrecognized', ['empty', 'error'] as string[]])(
    'falls back to the happy fixture for state %s in development',
    state => {
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findAllByType('Redirect')).toEqual([]);
      expect(renderer.root.findByType('CodingPlansListView').props.state).toMatchObject({
        kind: 'rows',
        live: expect.any(Array),
      });
      const listState = renderer.root.findByType('CodingPlansListView').props.state as {
        live: unknown[];
        ended: unknown[];
      };
      expect(listState.live).toHaveLength(3);
      expect(listState.ended).toHaveLength(1);
    }
  );
});
