import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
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
    ref.current = TestRenderer.create(createElement(CodeReviewerManualReviewRoute));
  });
  if (!ref.current) {
    throw new Error('route did not render');
  }
  return ref.current;
}

beforeEach(() => {
  useLocalSearchParamsMock.mockReset();
});

describe('CodeReviewerManualReviewRoute invalid scope', () => {
  it('renders InvalidRouteState with the Code Reviewer backTo when scope is undefined', () => {
    useLocalSearchParamsMock.mockReturnValue({ scope: undefined });
    const renderer = mountRoute();

    const invalid = findByType(renderer.root, 'InvalidRouteState');
    expect(invalid).toHaveLength(1);
    expect(propOf(invalid[0], 'backTo')).toBe('/(app)/code-reviewer');
    expect(findByType(renderer.root, 'ManualReviewScreen')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('renders InvalidRouteState with the Code Reviewer backTo when scope is an array', () => {
    useLocalSearchParamsMock.mockReturnValue({ scope: ['personal', 'org'] });
    const renderer = mountRoute();

    const invalid = findByType(renderer.root, 'InvalidRouteState');
    expect(invalid).toHaveLength(1);
    expect(propOf(invalid[0], 'backTo')).toBe('/(app)/code-reviewer');
    expect(findByType(renderer.root, 'ManualReviewScreen')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it.each(['../../agent-chat/new?prompt=hi', '..%2F..%2Fagent-chat%2Fnew%3Fprompt%3Dhi', 'org-1'])(
    'renders InvalidRouteState for invalid scope %o',
    scope => {
      useLocalSearchParamsMock.mockReturnValue({ scope });
      const renderer = mountRoute();

      const invalid = findByType(renderer.root, 'InvalidRouteState');
      expect(invalid).toHaveLength(1);
      expect(propOf(invalid[0], 'backTo')).toBe('/(app)/code-reviewer');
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
    const renderer = mountRoute();

    const screen = findByType(renderer.root, 'ManualReviewScreen');
    expect(screen).toHaveLength(1);
    expect(propOf(screen[0], 'scope')).toBe('personal');
    expect(findByType(renderer.root, 'InvalidRouteState')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });
});
