import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import MemberLimitRoute from './member-limit';

const useLocalSearchParamsMock = vi.hoisted(() => vi.fn());

vi.mock('expo-router', () => ({
  useLocalSearchParams: useLocalSearchParamsMock,
}));

vi.mock('@/components/invalid-route-state', () => ({
  InvalidRouteState: 'InvalidRouteState',
}));

vi.mock('@/components/organization/member-limit-sheet', () => ({
  MemberLimitSheet: 'MemberLimitSheet',
}));

// The account guard needs the organization provider and the navigation it
// dismisses; this suite proves the route's param validation only.
vi.mock('@/lib/hooks/use-leave-stale-organization-scope', () => ({
  useLeaveStaleOrganizationScope: () => false,
}));

function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

function propOf(instance: TestRenderer.ReactTestInstance | undefined, key: string): unknown {
  if (!instance) {
    return undefined;
  }
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return instance.props[key];
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

function mountRoute(): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(MemberLimitRoute));
  });
  if (!ref.current) {
    throw new Error('route did not render');
  }
  return ref.current;
}

beforeEach(() => {
  useLocalSearchParamsMock.mockReset();
});

describe('MemberLimitRoute invalid memberId', () => {
  it('renders InvalidRouteState with the organization backTo when memberId is undefined', () => {
    useLocalSearchParamsMock.mockReturnValue({ memberId: undefined });
    const renderer = mountRoute();

    const invalid = findByType(renderer.root, 'InvalidRouteState');
    expect(invalid).toHaveLength(1);
    expect(propOf(invalid[0], 'backTo')).toBe('/(app)/(tabs)/(3_profile)/organization');
    expect(findByType(renderer.root, 'MemberLimitSheet')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('renders InvalidRouteState with the organization backTo when memberId is an array', () => {
    useLocalSearchParamsMock.mockReturnValue({ memberId: ['m-1', 'm-2'] });
    const renderer = mountRoute();

    const invalid = findByType(renderer.root, 'InvalidRouteState');
    expect(invalid).toHaveLength(1);
    expect(propOf(invalid[0], 'backTo')).toBe('/(app)/(tabs)/(3_profile)/organization');
    expect(findByType(renderer.root, 'MemberLimitSheet')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });
});

describe('MemberLimitRoute valid memberId', () => {
  it('renders the member limit sheet with the parsed memberId', () => {
    useLocalSearchParamsMock.mockReturnValue({ memberId: 'm-1' });
    const renderer = mountRoute();

    const screen = findByType(renderer.root, 'MemberLimitSheet');
    expect(screen).toHaveLength(1);
    expect(propOf(screen[0], 'memberId')).toBe('m-1');
    expect(findByType(renderer.root, 'InvalidRouteState')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('selects the monthly editor when reached from the monthly row action', () => {
    useLocalSearchParamsMock.mockReturnValue({ memberId: 'm-1', period: 'monthly' });
    const renderer = mountRoute();

    const [screen] = findByType(renderer.root, 'MemberLimitSheet');
    expect(propOf(screen, 'period')).toBe('monthly');

    act(() => {
      renderer.unmount();
    });
  });
});
