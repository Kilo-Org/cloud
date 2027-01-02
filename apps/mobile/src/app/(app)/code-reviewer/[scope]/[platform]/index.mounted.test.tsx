// The overview route must take the `scope`+`platform` pair the `[platform]`
// layout validated instead of re-reading its own route params: expo-router
// seeds a nested navigator's initial screen with no params, so the child's own
// params can be absent — or belong to another route — while the layout's are
// valid. Indexing platform capabilities with that unvalidated value threw
// `Cannot read properties of undefined (reading 'label')`.

import { createElement } from 'react';
import { act } from '@/test/renderer';
import { findAll as findByType, mountElement } from '@/test/mounted-tree.test-helpers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type ReviewerScopePlatform } from '@/lib/code-reviewer-config';
import { ReviewerRouteParamsProvider } from '@/lib/hooks/use-reviewer-route-params';

import CodeReviewerPlatformRoute from './index';

const useLocalSearchParamsMock = vi.hoisted(() => vi.fn());

vi.mock('expo-router', () => ({
  useLocalSearchParams: useLocalSearchParamsMock,
}));

vi.mock('@/components/invalid-route-state', () => ({
  InvalidRouteState: 'InvalidRouteState',
}));

vi.mock('@/components/code-reviewer/platform-overview-screen', () => ({
  PlatformOverviewScreen: 'PlatformOverviewScreen',
}));

function mountUnderLayout(params: ReviewerScopePlatform) {
  return mountElement(
    <ReviewerRouteParamsProvider params={params}>
      <CodeReviewerPlatformRoute />
    </ReviewerRouteParamsProvider>
  );
}

beforeEach(() => {
  useLocalSearchParamsMock.mockReset();
});

describe('CodeReviewerPlatformRoute under the validated layout', () => {
  it('renders the overview for that pair when its own route params are empty', () => {
    useLocalSearchParamsMock.mockReturnValue({});
    const renderer = mountUnderLayout({
      kind: 'org',
      organizationId: 'org-1',
      platform: 'gitlab',
    });

    const screen = findByType(renderer.root, 'PlatformOverviewScreen');
    expect(screen).toHaveLength(1);
    expect(screen[0]?.props.scope).toBe('org-1');
    expect(screen[0]?.props.platform).toBe('gitlab');
    expect(findByType(renderer.root, 'InvalidRouteState')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the layout-validated pair when its own route params name another platform', () => {
    useLocalSearchParamsMock.mockReturnValue({ scope: 'personal', platform: 'github' });
    const renderer = mountUnderLayout({
      kind: 'org',
      organizationId: 'org-1',
      platform: 'bitbucket',
    });

    const screen = findByType(renderer.root, 'PlatformOverviewScreen');
    expect(screen).toHaveLength(1);
    expect(screen[0]?.props.scope).toBe('org-1');
    expect(screen[0]?.props.platform).toBe('bitbucket');

    act(() => {
      renderer.unmount();
    });
  });

  it('renders the personal scope under the personal pair', () => {
    useLocalSearchParamsMock.mockReturnValue({});
    const renderer = mountUnderLayout({ kind: 'personal', platform: 'github' });

    const screen = findByType(renderer.root, 'PlatformOverviewScreen');
    expect(screen).toHaveLength(1);
    expect(screen[0]?.props.scope).toBe('personal');
    expect(screen[0]?.props.platform).toBe('github');

    act(() => {
      renderer.unmount();
    });
  });
});

describe('CodeReviewerPlatformRoute outside the validated layout', () => {
  it('renders InvalidRouteState instead of indexing an unvalidated platform', () => {
    useLocalSearchParamsMock.mockReturnValue({});
    const renderer = mountElement(createElement(CodeReviewerPlatformRoute));

    const invalid = findByType(renderer.root, 'InvalidRouteState');
    expect(invalid).toHaveLength(1);
    expect(invalid[0]?.props.backTo).toBe('/(app)/code-reviewer');
    expect(findByType(renderer.root, 'PlatformOverviewScreen')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });
});
