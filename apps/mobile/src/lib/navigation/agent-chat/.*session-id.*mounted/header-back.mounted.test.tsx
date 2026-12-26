import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '../../../../test/renderer';
import { AGENTS_SESSIONS_INDEX_HREF } from '../../../agents-sessions-route';
import { useSessionHeaderBack } from '../../back-to-agents-sessions';

const routerState = vi.hoisted(() => ({
  canGoBack: false,
  back: vi.fn(),
  push: vi.fn(),
  currentIndex: 0,
}));

vi.mock('expo-router', () => ({
  useNavigation: () => ({
    getState: () => ({ index: routerState.currentIndex, routes: [{ key: 'only' }] }),
    addListener: () => () => undefined,
  }),
  useRouter: () => ({
    canGoBack: () => routerState.canGoBack,
    back: routerState.back,
  }),
}));
// The fallback's push-then-retire mechanics are their own suite's.
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: routerState.push }),
}));

function mountHeaderBack(): {
  press: () => void;
  renderer: TestRenderer.ReactTestRenderer;
} {
  const holder: { back: (() => void) | undefined } = { back: undefined };
  function HeaderRoute(): null {
    holder.back = useSessionHeaderBack();
    return null;
  }
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(HeaderRoute));
  });
  if (!ref.current || !holder.back) {
    throw new Error('header Back did not mount');
  }
  const back = holder.back;
  return {
    press: () => {
      act(() => {
        back();
      });
    },
    renderer: ref.current,
  };
}

beforeEach(() => {
  routerState.canGoBack = false;
  routerState.back.mockReset();
  routerState.push.mockReset();
});

describe('useSessionHeaderBack', () => {
  it('pops when a route sits beneath the session', () => {
    routerState.canGoBack = true;
    const { press, renderer } = mountHeaderBack();

    press();
    expect(routerState.back).toHaveBeenCalledTimes(1);
    expect(routerState.push).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('returns to the sessions list when the session is the only route', () => {
    const { press, renderer } = mountHeaderBack();

    press();
    expect(routerState.push).toHaveBeenCalledExactlyOnceWith(AGENTS_SESSIONS_INDEX_HREF);
    expect(routerState.back).not.toHaveBeenCalled();
    renderer.unmount();
  });
});
