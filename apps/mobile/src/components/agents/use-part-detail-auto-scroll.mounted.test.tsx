import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePartDetailAutoScroll } from './use-part-detail-auto-scroll';
import { MOMENTUM_BOUND_MS } from './use-session-list-scroll-timeouts';

type HookResult = ReturnType<typeof usePartDetailAutoScroll>;
type HandlerEvent = Parameters<HookResult['handleScroll']>[0];

const scrollToEnd = vi.fn<(params?: { animated?: boolean }) => void>();
const mountedRenderers: TestRenderer.ReactTestRenderer[] = [];

function scrollEvent({
  offsetY,
  contentHeight,
  viewportHeight,
}: {
  offsetY: number;
  contentHeight: number;
  viewportHeight: number;
}): HandlerEvent {
  return {
    nativeEvent: {
      contentOffset: { x: 0, y: offsetY },
      contentSize: { width: 0, height: contentHeight },
      layoutMeasurement: { width: 0, height: viewportHeight },
    },
  } as unknown as HandlerEvent;
}

const atBottomEvent = scrollEvent({ offsetY: 600, contentHeight: 1000, viewportHeight: 400 });
const awayEvent = scrollEvent({ offsetY: 0, contentHeight: 1000, viewportHeight: 400 });

type ProbeProps = { enabled: boolean; resetKey: string };

function mountHook({ enabled = true, resetKey = 'open' } = {}) {
  const snapshot: { current: HookResult | null } = { current: null };
  function Probe({ enabled: enabledProp, resetKey: resetKeyProp }: ProbeProps) {
    const hook = usePartDetailAutoScroll({ enabled: enabledProp, resetKey: resetKeyProp });
    snapshot.current = hook;
    return createElement('View', null);
  }

  const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    holder.current = TestRenderer.create(createElement(Probe, { enabled, resetKey }));
  });
  const mounted = holder.current;
  if (!mounted) {
    throw new Error('renderer was not created');
  }
  mountedRenderers.push(mounted);

  const hook = (): HookResult => {
    const current = snapshot.current;
    if (current === null) {
      throw new Error('the hook did not mount');
    }
    return current;
  };
  const scrollRef = hook().scrollRef as { current: unknown };
  scrollRef.current = { scrollToEnd };

  return {
    hook,
    update: (next: { enabled?: boolean; resetKey?: string }) => {
      act(() => {
        mounted.update(createElement(Probe, { enabled, resetKey, ...next }));
      });
    },
    unmount: () => {
      act(() => {
        mounted.unmount();
      });
      const index = mountedRenderers.indexOf(mounted);
      if (index !== -1) {
        mountedRenderers.splice(index, 1);
      }
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  scrollToEnd.mockReset();
});

afterEach(() => {
  for (const renderer of mountedRenderers.splice(0)) {
    renderer.unmount();
  }
  vi.useRealTimers();
});

describe('usePartDetailAutoScroll', () => {
  it('follows content growth and layout only when enabled', () => {
    const disabled = mountHook({ enabled: false });
    disabled.hook().handleContentSizeChange(0, 400);
    disabled.hook().handleLayout();
    expect(scrollToEnd).not.toHaveBeenCalled();
    disabled.unmount();

    const hook = mountHook();
    hook.hook().handleContentSizeChange(0, 400);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);
    expect(scrollToEnd).toHaveBeenLastCalledWith({ animated: false });

    act(() => {
      vi.advanceTimersByTime(150);
    });
    hook.hook().handleLayout();
    expect(scrollToEnd).toHaveBeenCalledTimes(2);
  });

  it('keeps the 150ms programmatic-scroll guard around content follow', () => {
    const hook = mountHook();
    hook.hook().handleContentSizeChange(0, 400);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(149);
      hook.hook().handleScroll(awayEvent);
    });
    hook.hook().handleContentSizeChange(0, 500);
    expect(scrollToEnd).toHaveBeenCalledTimes(2);

    act(() => {
      vi.advanceTimersByTime(150);
      hook.hook().handleScroll(awayEvent);
    });
    hook.hook().handleContentSizeChange(0, 600);
    expect(scrollToEnd).toHaveBeenCalledTimes(2);
  });

  it('settles a short drag after 100ms before following again', () => {
    const hook = mountHook();
    hook.hook().handleContentSizeChange(0, 400);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);

    hook.hook().handleScrollBeginDrag();
    hook.hook().handleScrollEndDrag(atBottomEvent);
    hook.hook().handleContentSizeChange(0, 500);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(99);
    });
    hook.hook().handleContentSizeChange(0, 600);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    hook.hook().handleContentSizeChange(0, 700);
    expect(scrollToEnd).toHaveBeenCalledTimes(2);
  });

  it('follows again after a fling whose momentum end never arrives', () => {
    const hook = mountHook();
    hook.hook().handleContentSizeChange(0, 400);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);

    hook.hook().handleScrollBeginDrag();
    hook.hook().handleMomentumScrollBegin();
    hook.hook().handleContentSizeChange(0, 500);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(MOMENTUM_BOUND_MS - 1);
    });
    hook.hook().handleContentSizeChange(0, 600);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);

    // The shared momentum bound ends the motion even though no momentum-end
    // callback arrived, so streaming content can follow again.
    act(() => {
      vi.advanceTimersByTime(1);
    });
    hook.hook().handleContentSizeChange(0, 700);
    expect(scrollToEnd).toHaveBeenCalledTimes(2);
  });

  it('resets follow state and cancels timers on resetKey changes', () => {
    const hook = mountHook();
    hook.hook().handleContentSizeChange(0, 400);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);

    hook.hook().handleScrollBeginDrag();
    hook.hook().handleScroll(awayEvent);
    hook.hook().handleScrollEndDrag(awayEvent);
    hook.hook().handleContentSizeChange(0, 500);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);

    hook.update({ resetKey: 'closed' });
    expect(vi.getTimerCount()).toBe(0);
    hook.hook().handleContentSizeChange(0, 600);
    expect(scrollToEnd).toHaveBeenCalledTimes(2);
  });

  it('cancels reset and momentum timers on unmount', () => {
    const resetHook = mountHook();
    resetHook.hook().handleContentSizeChange(0, 400);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    resetHook.unmount();
    expect(vi.getTimerCount()).toBe(0);

    const flingHook = mountHook();
    flingHook.hook().handleScrollBeginDrag();
    flingHook.hook().handleMomentumScrollBegin();
    expect(vi.getTimerCount()).toBe(1);

    flingHook.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
