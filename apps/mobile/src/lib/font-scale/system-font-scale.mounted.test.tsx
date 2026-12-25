import { createElement, type ReactElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SystemFontScaleProvider } from './system-font-scale';
import { SystemFontScaleContext, useLiveFontScale } from './system-font-scale-context';

type WindowDimensions = {
  width: number;
  height: number;
  scale: number;
  fontScale: number;
};

const native = vi.hoisted(() => {
  let dimensions: WindowDimensions = { width: 400, height: 800, scale: 2, fontScale: 1 };
  let live: number | null = null;
  const dimensionListeners = new Set<() => void>();
  const liveListeners = new Set<(value: number | null) => void>();

  return {
    getDimensions: () => dimensions,
    subscribeDimensions: (listener: () => void) => {
      dimensionListeners.add(listener);
      return () => {
        dimensionListeners.delete(listener);
      };
    },
    setDimensions: (next: WindowDimensions) => {
      dimensions = next;
      for (const listener of dimensionListeners) {
        listener();
      }
    },
    getLive: () => live,
    subscribeLive: (listener: (value: number | null) => void) => {
      liveListeners.add(listener);
      return {
        remove: () => {
          liveListeners.delete(listener);
        },
      };
    },
    setLive: (next: number | null) => {
      live = next;
      for (const listener of liveListeners) {
        listener(next);
      }
    },
    dimensionListenerCount: () => dimensionListeners.size,
    liveListenerCount: () => liveListeners.size,
    reset: () => {
      dimensions = { width: 400, height: 800, scale: 2, fontScale: 1 };
      live = null;
      dimensionListeners.clear();
      liveListeners.clear();
    },
    useWindowDimensions: vi.fn(),
  };
});

vi.mock('react-native', async () => {
  const React = await import('react');
  return {
    AppState: { addEventListener: () => ({ remove: () => undefined }) },
    useWindowDimensions: () => {
      native.useWindowDimensions();
      return React.useSyncExternalStore(
        native.subscribeDimensions,
        native.getDimensions,
        native.getDimensions
      );
    },
  };
});

vi.mock('@/lib/font-scale/native-font-scale', () => ({
  readLiveFontScale: native.getLive,
  subscribeToFontScale: native.subscribeLive,
}));

let renders = 0;

function FontScaleProbe() {
  renders += 1;
  const scale = useLiveFontScale();
  return createElement('FontScale', { scale });
}

const mounted: TestRenderer.ReactTestRenderer[] = [];

function mountElement(element: ReactElement): TestRenderer.ReactTestRenderer {
  const renderer: { current?: TestRenderer.ReactTestRenderer } = {};
  act(() => {
    renderer.current = TestRenderer.create(element);
  });
  if (!renderer.current) {
    throw new Error('the tree did not mount');
  }
  mounted.push(renderer.current);
  return renderer.current;
}

function mountInsideProvider(...children: ReactNode[]): TestRenderer.ReactTestRenderer {
  return mountElement(createElement(SystemFontScaleProvider, null, ...children));
}

function unmount(renderer: TestRenderer.ReactTestRenderer): void {
  renderer.unmount();
  const index = mounted.indexOf(renderer);
  if (index !== -1) {
    mounted.splice(index, 1);
  }
  expect(native.dimensionListenerCount()).toBe(0);
  expect(native.liveListenerCount()).toBe(0);
}

function scaleOf(renderer: TestRenderer.ReactTestRenderer): number {
  return renderer.root.findByType('FontScale').props.scale as number;
}

beforeEach(() => {
  native.reset();
  native.useWindowDimensions.mockClear();
  renders = 0;
});

afterEach(() => {
  for (const renderer of mounted.splice(0)) {
    renderer.unmount();
  }
});

describe('SystemFontScaleProvider subscriptions', () => {
  it('subscribes to window dimensions once for every mounted consumer', () => {
    const renderer = mountInsideProvider(
      createElement(FontScaleProbe),
      createElement(FontScaleProbe),
      createElement(FontScaleProbe),
      createElement(FontScaleProbe)
    );

    expect(native.useWindowDimensions).toHaveBeenCalledTimes(1);
    expect(native.dimensionListenerCount()).toBe(1);
    expect(native.liveListenerCount()).toBe(1);
    expect(renderer.root.findAllByType('FontScale').map(node => node.props.scale)).toEqual([
      1, 1, 1, 1,
    ]);

    unmount(renderer);
  });

  it('does not re-render consumers on window resizes with an unchanged font scale', () => {
    const renderer = mountInsideProvider(createElement(FontScaleProbe));

    expect(renders).toBe(1);
    expect(scaleOf(renderer)).toBe(1);

    act(() => {
      native.setDimensions({ width: 400, height: 500, scale: 2, fontScale: 1 });
    });

    expect(renders).toBe(1);
    expect(scaleOf(renderer)).toBe(1);

    act(() => {
      native.setDimensions({ width: 400, height: 500, scale: 2, fontScale: 2 });
    });

    expect(renders).toBe(2);
    expect(scaleOf(renderer)).toBe(2);

    unmount(renderer);
  });

  it('prefers the live provider scale over the window fallback and keeps consumers updated', () => {
    native.setLive(1.5);
    const renderer = mountInsideProvider(createElement(FontScaleProbe));

    expect(scaleOf(renderer)).toBe(1.5);

    act(() => {
      native.setDimensions({ width: 400, height: 500, scale: 2, fontScale: 1 });
    });
    expect(renders).toBe(1);

    act(() => {
      native.setLive(2);
    });
    expect(scaleOf(renderer)).toBe(2);
    expect(renders).toBe(2);

    unmount(renderer);
  });

  it('reads the system context, then the default scale, outside the provider', () => {
    const reads: number[] = [];
    function Reader() {
      reads.push(useLiveFontScale());
      return null;
    }
    const renderer = mountElement(
      createElement(
        SystemFontScaleContext.Provider,
        { value: 2 },
        createElement(Reader),
        createElement(Reader)
      )
    );

    expect(reads).toEqual([2, 2]);
    expect(native.useWindowDimensions).not.toHaveBeenCalled();

    unmount(renderer);

    reads.length = 0;
    const unprovided = mountElement(createElement(Reader));

    expect(reads).toEqual([1]);
    expect(native.useWindowDimensions).not.toHaveBeenCalled();

    unmount(unprovided);
  });
});
