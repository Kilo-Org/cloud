import { act } from '@/test/renderer';
import { findAll as findByType, mountComponent } from '@/test/mounted-tree.test-helpers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import CodeReviewerManualReviewRoute from './manual-review';

const useLocalSearchParamsMock = vi.hoisted(() => vi.fn());

vi.mock('expo-router', () => ({
  useLocalSearchParams: useLocalSearchParamsMock,
}));

vi.mock('@/components/invalid-route-state', () => ({
  InvalidRouteState: 'InvalidRouteState',
}));

vi.mock('@/components/code-reviewer/manual-review-screen', () => ({
  ManualReviewScreen: 'ManualReviewScreen',
}));

beforeEach(() => {
  useLocalSearchParamsMock.mockReset();
});

describe('CodeReviewerManualReviewRoute invalid scope', () => {
  it('renders InvalidRouteState with the Code Reviewer backTo when scope is undefined', () => {
    useLocalSearchParamsMock.mockReturnValue({ scope: undefined });
    const renderer = mountComponent(CodeReviewerManualReviewRoute);

    const invalid = findByType(renderer.root, 'InvalidRouteState');
    expect(invalid).toHaveLength(1);
    expect(invalid[0]?.props.backTo).toBe('/(app)/code-reviewer');
    expect(findByType(renderer.root, 'ManualReviewScreen')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('renders InvalidRouteState with the Code Reviewer backTo when scope is an array', () => {
    useLocalSearchParamsMock.mockReturnValue({ scope: ['personal', 'org'] });
    const renderer = mountComponent(CodeReviewerManualReviewRoute);

    const invalid = findByType(renderer.root, 'InvalidRouteState');
    expect(invalid).toHaveLength(1);
    expect(invalid[0]?.props.backTo).toBe('/(app)/code-reviewer');
    expect(findByType(renderer.root, 'ManualReviewScreen')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it.each(['../../agent-chat/new?prompt=hi', '..%2F..%2Fagent-chat%2Fnew%3Fprompt%3Dhi', 'org-1'])(
    'renders InvalidRouteState for invalid scope %o',
    scope => {
      useLocalSearchParamsMock.mockReturnValue({ scope });
      const renderer = mountComponent(CodeReviewerManualReviewRoute);

      const invalid = findByType(renderer.root, 'InvalidRouteState');
      expect(invalid).toHaveLength(1);
      expect(invalid[0]?.props.backTo).toBe('/(app)/code-reviewer');
      expect(findByType(renderer.root, 'ManualReviewScreen')).toHaveLength(0);

      act(() => {
        renderer.unmount();
      });
    }
  );
});

describe('CodeReviewerManualReviewRoute valid scope', () => {
  it('renders the manual review screen with the parsed scope', () => {
    useLocalSearchParamsMock.mockReturnValue({ scope: 'personal' });
    const renderer = mountComponent(CodeReviewerManualReviewRoute);

    const screen = findByType(renderer.root, 'ManualReviewScreen');
    expect(screen).toHaveLength(1);
    expect(screen[0]?.props.scope).toBe('personal');
    expect(findByType(renderer.root, 'InvalidRouteState')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });
});
