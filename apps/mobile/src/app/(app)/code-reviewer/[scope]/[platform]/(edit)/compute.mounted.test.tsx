// Organization-scope guard and organization id forwarding of the compute
// picker route. The picker's trial-refusal role handling reads the role for
// the route's organization, so the route must hand over that organization id
// rather than leaving the screen to treat the save as unbound.

import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ComputeRoute from './compute';

const state = vi.hoisted(() => ({
  scope: 'org_1',
  platform: 'github' as 'github' | 'gitlab' | 'bitbucket',
  screenProps: [] as {
    title?: string;
    organizationId?: string | null;
    onSelect?: (value: string | null) => Promise<unknown>;
  }[],
  invalidRoutes: [] as { backTo?: string }[],
}));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/lib/hooks/use-reviewer-route-params', () => ({
  useReviewerRouteParams: () => ({ scope: state.scope, platform: state.platform }),
}));
vi.mock('@/components/invalid-route-state', () => ({
  InvalidRouteState: (props: { backTo?: string }) => {
    state.invalidRoutes.push(props);
    return createElement('InvalidRouteState', props);
  },
}));
vi.mock('@/components/code-reviewer/reviewer-error-screen', () => ({
  ReviewerErrorScreen: (props: { children?: ReactNode }) =>
    createElement('ReviewerErrorScreen', props),
}));
vi.mock('@/components/code-reviewer/compute-allocation-screen', () => ({
  ComputeAllocationScreen: (props: {
    title?: string;
    organizationId?: string | null;
    onSelect?: (value: string | null) => Promise<unknown>;
  }) => {
    state.screenProps.push(props);
    return createElement('ComputeAllocationScreen', props);
  },
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  reviewerOrganizationId: (scope: string) => (scope === 'personal' ? undefined : scope),
  useReviewConfig: () => ({ data: { sandboxAllocation: null }, isFetching: false }),
  useSaveReviewConfig: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('@/lib/hooks/use-query-body-state', () => ({
  useQueryBodyState: () => ({ body: { status: 'ready' } }),
  queryBodyFailure: () => null,
}));
vi.mock('@/lib/hooks/use-reviewer-compute-options', () => ({
  useReviewerComputeOptions: () => ({ data: { enabled: true, options: [] }, isFetching: false }),
}));

beforeEach(() => {
  state.scope = 'org_1';
  state.platform = 'github';
  state.screenProps = [];
  state.invalidRoutes = [];
});

function mount(): TestRenderer.ReactTestRenderer {
  const ref = { current: undefined as TestRenderer.ReactTestRenderer | undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(ComputeRoute));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('route did not render');
  }
  return renderer;
}

describe('compute picker route', () => {
  it('passes the route organization id to the picker screen', () => {
    mount();

    expect(state.invalidRoutes).toEqual([]);
    expect(state.screenProps.at(-1)?.organizationId).toBe('org_1');
  });

  it('rejects the personal scope instead of opening the organization picker', () => {
    state.scope = 'personal';
    mount();

    expect(state.screenProps).toEqual([]);
    expect(state.invalidRoutes.at(-1)?.backTo).toContain('/code-reviewer/personal/github');
  });
});
