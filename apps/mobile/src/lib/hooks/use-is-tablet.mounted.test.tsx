import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/* eslint-disable import/first -- the react-native mock must be registered before the hook import */
type DimensionsEvent = { window: { width: number; height: number } };

const native = vi.hoisted(() => {
  const listeners = new Set<(event: DimensionsEvent) => void>();
  const removals: ReturnType<typeof vi.fn>[] = [];
  const addEventListener = vi.fn((_event: string, listener: (event: DimensionsEvent) => void) => {
    listeners.add(listener);
    const remove = vi.fn(() => {
      listeners.delete(listener);
    });
    removals.push(remove);
    return { remove };
  });
  const state = {
    window: { width: 390, height: 844 },
    os: 'ios',
    isPad: false,
    listeners,
    removals,
    addEventListener,
    emit(width: number, height: number) {
      state.window = { width, height };
      const event = { window: state.window };
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
  return state;
});

vi.mock('react-native', () => ({
  Dimensions: {
    get: () => ({ window: native.window }),
    addEventListener: native.addEventListener,
  },
  Platform: {
    get OS() {
      return native.os;
    },
    get isPad() {
      return native.isPad;
    },
  },
}));

import { useIsTablet } from './use-is-tablet';
/* eslint-enable import/first */

let renderCount = 0;
let observed: boolean | undefined = undefined;

function Harness() {
  renderCount += 1;
  observed = useIsTablet();
  return createElement('TabletProbe', null, String(observed));
}

function mount(): TestRenderer.ReactTestRenderer {
  renderCount = 0;
  observed = undefined;
  const mounted: { renderer: TestRenderer.ReactTestRenderer | undefined } = {
    renderer: undefined,
  };
  act(() => {
    mounted.renderer = TestRenderer.create(createElement(Harness));
  });
  if (!mounted.renderer) {
    throw new Error('renderer was not created');
  }
  return mounted.renderer;
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

beforeEach(() => {
  native.window = { width: 390, height: 844 };
  native.os = 'ios';
  native.isPad = false;
  native.listeners.clear();
  native.removals.length = 0;
  native.addEventListener.mockClear();
});

afterEach(() => {
  if (renderer) {
    act(() => {
      renderer?.unmount();
    });
    renderer = undefined;
  }
});

describe('useIsTablet', () => {
  it('re-renders only when a dimension change flips phone/tablet classification', () => {
    renderer = mount();
    expect(observed).toBe(false);
    expect(renderCount).toBe(1);

    act(() => {
      native.emit(844, 390);
      native.emit(430, 932);
      native.emit(390, 844);
    });
    expect(observed).toBe(false);
    expect(renderCount).toBe(1);

    act(() => {
      native.emit(1024, 768);
    });
    expect(observed).toBe(true);
    expect(renderCount).toBe(2);

    act(() => {
      native.emit(768, 1024);
      native.emit(600, 1200);
      native.emit(1024, 768);
    });
    expect(observed).toBe(true);
    expect(renderCount).toBe(2);

    act(() => {
      native.emit(390, 844);
    });
    expect(observed).toBe(false);
    expect(renderCount).toBe(3);

    act(() => {
      renderer?.unmount();
    });
    renderer = undefined;
    expect(native.listeners.size).toBe(0);
    expect(native.removals).toHaveLength(1);
    expect(native.removals[0]).toHaveBeenCalledOnce();
  });

  it('treats iPad hardware as tablet regardless of dimensions', () => {
    native.isPad = true;
    native.window = { width: 320, height: 480 };
    renderer = mount();
    expect(observed).toBe(true);
    expect(renderCount).toBe(1);

    act(() => {
      native.emit(480, 320);
      native.emit(320, 568);
    });
    expect(observed).toBe(true);
    expect(renderCount).toBe(1);
  });

  it('ignores Platform.isPad on non-iOS platforms', () => {
    native.os = 'android';
    native.isPad = true;
    native.window = { width: 400, height: 600 };
    renderer = mount();
    expect(observed).toBe(false);
    expect(renderCount).toBe(1);
  });
});
