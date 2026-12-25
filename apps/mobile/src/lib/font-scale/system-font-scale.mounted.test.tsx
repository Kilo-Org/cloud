import { type ReactElement } from 'react';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LayoutFontScaleContext,
  SystemFontScaleContext,
  useLiveFontScale,
} from './system-font-scale-context';
import { SystemFontScaleProvider } from './system-font-scale';

type WindowDimensions = { width: number; height: number; scale: number; fontScale: number };

const native = vi.hoisted(() => {
  let live: number | null = null;
  const listeners = new Set<(fontScale: number) => void>();

  return {
    read: () => live,
    setLive: (next: number | null) => {
      live = next;
    },
    emit: (fontScale: number) => {
      live = fontScale;
      for (const listener of listeners) {
        listener(fontScale);
      }
    },
    subscribe: (listener: (fontScale: number) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    reset: () => {
      live = null;
      listeners.clear();
    },
  };
});

const dimensions = vi.hoisted(() => {
  let snapshot: WindowDimensions = { width: 400, height: 800, scale: 1, fontScale: 1 };
  const listeners = new Set<() => void>();

  return {
    get: (): WindowDimensions => snapshot,
    set: (next: Partial<WindowDimensions>) => {
      snapshot = { ...snapshot, ...next };
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset: () => {
      snapshot = { width: 400, height: 800, scale: 1, fontScale: 1 };
      listeners.clear();
    },
  };
});

const appState = vi.hoisted(() => {
  let listeners = new Set<(state: string) => void>();
  return {
    add: (listener: (state: string) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    emit: (state: string) => {
      for (const listener of listeners) {
        listener(state);
      }
    },
    reset: () => {
      listeners = new Set();
    },
  };
});

let windowDimensionCalls = 0;

vi.mock('@/lib/font-scale/native-font-scale', () => ({
  readLiveFontScale: () => native.read(),
  subscribeToFontScale: (listener: (fontScale: number) => void) => native.subscribe(listener),
}));

vi.mock('react-native', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    AppState: {
      addEventListener: (_event: string, listener: (state: string) => void) =>
        appState.add(listener),
    },
    useWindowDimensions: () => {
      windowDimensionCalls += 1;
      return useSyncExternalStore(dimensions.subscribe, dimensions.get, dimensions.get);
    },
  };
});

let renderedScales: number[] = [];
let consumerRenders = 0;

function ScaleProbe() {
  consumerRenders += 1;
  renderedScales.push(useLiveFontScale());
  return null;
}

function lastScale(): number {
  const scale = renderedScales.at(-1);
  if (scale === undefined) {
    throw new Error('the scale probe did not render');
  }
  return scale;
}

async function mount(element: ReactElement): Promise<ReactTestRenderer> {
  const ref: { current?: ReactTestRenderer } = {};
  await act(() => {
    ref.current = TestRenderer.create(element);
  });
  if (!ref.current) {
    throw new Error('the tree did not mount');
  }
  return ref.current;
}

beforeEach(() => {
  native.reset();
  dimensions.reset();
  appState.reset();
  windowDimensionCalls = 0;
  renderedScales = [];
  consumerRenders = 0;
});

describe('SystemFontScaleProvider context', () => {
  it('reads window dimensions once for the whole tree', async () => {
    native.setLive(1.4);
    dimensions.set({ fontScale: 1.2 });
    const probes = Array.from({ length: 5 }, (_, index) => <ScaleProbe key={index} />);
    const renderer = await mount(<SystemFontScaleProvider>{probes}</SystemFontScaleProvider>);

    expect(windowDimensionCalls).toBe(1);
    expect(renderedScales).toHaveLength(5);
    expect(renderedScales.every(scale => scale === 1.4)).toBe(true);

    renderer.unmount();
  });

  it('publishes the window font scale when there is no live module and ignores other resizes', async () => {
    dimensions.set({ fontScale: 1.3 });
    const renderer = await mount(
      <SystemFontScaleProvider>
        <ScaleProbe />
      </SystemFontScaleProvider>
    );

    expect(lastScale()).toBe(1.3);
    expect(consumerRenders).toBe(1);

    act(() => {
      dimensions.set({ width: 800, height: 400, fontScale: 1.3 });
    });
    expect(lastScale()).toBe(1.3);
    expect(consumerRenders).toBe(1);

    act(() => {
      dimensions.set({ fontScale: 1.9 });
    });
    expect(lastScale()).toBe(1.9);
    expect(consumerRenders).toBe(2);

    renderer.unmount();
  });

  it('updates every consumer on native font scale events and app resume', async () => {
    native.setLive(1);
    dimensions.set({ fontScale: 1 });
    const probes = Array.from({ length: 3 }, (_, index) => <ScaleProbe key={index} />);
    const renderer = await mount(<SystemFontScaleProvider>{probes}</SystemFontScaleProvider>);

    expect(renderedScales).toHaveLength(3);

    act(() => {
      native.emit(1.6);
    });
    expect(renderedScales.slice(-3)).toEqual([1.6, 1.6, 1.6]);

    native.setLive(2);
    act(() => {
      appState.emit('active');
    });
    expect(renderedScales.slice(-3)).toEqual([2, 2, 2]);

    renderer.unmount();
  });

  it('falls back from layout to live context to the default scale outside the provider', async () => {
    const plain = await mount(<ScaleProbe />);
    expect(lastScale()).toBe(1);
    expect(windowDimensionCalls).toBe(0);
    plain.unmount();

    const liveOnly = await mount(
      <SystemFontScaleContext.Provider value={2}>
        <ScaleProbe />
      </SystemFontScaleContext.Provider>
    );
    expect(lastScale()).toBe(2);
    expect(windowDimensionCalls).toBe(0);
    liveOnly.unmount();

    const layoutPreferred = await mount(
      <SystemFontScaleContext.Provider value={2}>
        <LayoutFontScaleContext.Provider value={1.5}>
          <ScaleProbe />
        </LayoutFontScaleContext.Provider>
      </SystemFontScaleContext.Provider>
    );
    expect(lastScale()).toBe(1.5);
    expect(windowDimensionCalls).toBe(0);
    layoutPreferred.unmount();

    const liveFallback = await mount(
      <SystemFontScaleContext.Provider value={2}>
        <LayoutFontScaleContext.Provider value={null}>
          <ScaleProbe />
        </LayoutFontScaleContext.Provider>
      </SystemFontScaleContext.Provider>
    );
    expect(lastScale()).toBe(2);
    expect(windowDimensionCalls).toBe(0);
    liveFallback.unmount();
  });
});
