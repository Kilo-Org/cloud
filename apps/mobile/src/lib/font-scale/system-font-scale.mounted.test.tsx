import { type ReactNode } from 'react';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SystemFontScaleProvider } from './system-font-scale';
import {
  LayoutFontScaleContext,
  SystemFontScaleContext,
  useLiveFontScale,
  useSystemFontScale,
} from './system-font-scale-context';

const nativeFontScale = vi.hoisted(() => {
  let value: number | null = null;
  let listener: ((fontScale: number) => void) | null = null;

  return {
    get: () => value,
    reset: () => {
      value = null;
      listener = null;
    },
    set: (next: number | null) => {
      value = next;
    },
    emit: (next: number) => {
      value = next;
      listener?.(next);
    },
    subscribe: (nextListener: (fontScale: number) => void) => {
      listener = nextListener;
      return {
        remove: () => {
          if (listener === nextListener) {
            listener = null;
          }
        },
      };
    },
    hasListener: () => listener !== null,
  };
});

const appState = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    addEventListener: (_type: string, listener: (state: string) => void) => {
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
      listeners.clear();
    },
    hasListeners: () => listeners.size > 0,
  };
});

type WindowDimensionsSnapshot = {
  width: number;
  height: number;
  scale: number;
  fontScale: number;
};

const windowDimensions = vi.hoisted(() => {
  let snapshot: WindowDimensionsSnapshot = { width: 400, height: 800, scale: 1, fontScale: 1 };
  const listeners = new Set<() => void>();
  return {
    get: () => snapshot,
    set: (patch: Partial<WindowDimensionsSnapshot>) => {
      snapshot = { ...snapshot, ...patch };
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
    counts: { useWindowDimensions: 0 },
  };
});

vi.mock('@/lib/font-scale/native-font-scale', () => ({
  readLiveFontScale: () => nativeFontScale.get(),
  subscribeToFontScale: (listener: (fontScale: number) => void) =>
    nativeFontScale.subscribe(listener),
}));

vi.mock('react-native', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    AppState: { addEventListener: appState.addEventListener },
    useWindowDimensions: () => {
      windowDimensions.counts.useWindowDimensions += 1;
      return useSyncExternalStore(
        windowDimensions.subscribe,
        windowDimensions.get,
        windowDimensions.get
      );
    },
  };
});

const latestScales = new Map<number, number>();
let consumerRenders = 0;
let systemValue: number | null | undefined = undefined;

function FontScaleProbe({ id = 0 }: Readonly<{ id?: number }>) {
  const scale = useLiveFontScale();
  latestScales.set(id, scale);
  consumerRenders += 1;
  return null;
}

function SystemFontScaleProbe() {
  systemValue = useSystemFontScale();
  return null;
}

function scalesById(ids: number[]): number[] {
  return ids.map(id => {
    const scale = latestScales.get(id);
    if (scale === undefined) {
      throw new Error(`probe ${id} did not render`);
    }
    return scale;
  });
}

function mount(children: ReactNode): ReactTestRenderer {
  const renderer: { current?: ReactTestRenderer } = {};
  act(() => {
    renderer.current = TestRenderer.create(<>{children}</>);
  });
  if (!renderer.current) {
    throw new Error('the tree did not mount');
  }
  return renderer.current;
}

beforeEach(() => {
  nativeFontScale.reset();
  appState.reset();
  windowDimensions.reset();
  windowDimensions.counts.useWindowDimensions = 0;
  latestScales.clear();
  consumerRenders = 0;
  systemValue = undefined;
});

describe('SystemFontScaleProvider consumers', () => {
  it('reads the live scale without subscribing each consumer to window dimensions', () => {
    nativeFontScale.set(1.4);
    const renderer = mount(
      <SystemFontScaleProvider>
        <FontScaleProbe id={1} />
        <FontScaleProbe id={2} />
        <FontScaleProbe id={3} />
      </SystemFontScaleProvider>
    );

    expect(scalesById([1, 2, 3])).toEqual([1.4, 1.4, 1.4]);
    expect(windowDimensions.counts.useWindowDimensions).toBe(1);
    expect(nativeFontScale.hasListener()).toBe(true);

    renderer.unmount();
    expect(nativeFontScale.hasListener()).toBe(false);
    expect(appState.hasListeners()).toBe(false);
  });

  it('falls back to the window scale when the native value is unavailable', () => {
    nativeFontScale.set(null);
    windowDimensions.set({ fontScale: 1.3 });
    const renderer = mount(
      <SystemFontScaleProvider>
        <FontScaleProbe id={1} />
        <FontScaleProbe id={2} />
        <SystemFontScaleProbe />
      </SystemFontScaleProvider>
    );

    expect(scalesById([1, 2])).toEqual([1.3, 1.3]);
    expect(systemValue).toBeNull();
    expect(windowDimensions.counts.useWindowDimensions).toBe(1);

    renderer.unmount();
  });

  it('updates every consumer on a native change and on resume', () => {
    nativeFontScale.set(1);
    const renderer = mount(
      <SystemFontScaleProvider>
        <FontScaleProbe id={1} />
        <FontScaleProbe id={2} />
      </SystemFontScaleProvider>
    );

    expect(scalesById([1, 2])).toEqual([1, 1]);

    for (const invalid of [0, Number.NaN]) {
      act(() => {
        nativeFontScale.emit(invalid);
      });
      expect(scalesById([1, 2])).toEqual([1, 1]);
    }

    act(() => {
      nativeFontScale.emit(1.5);
    });
    expect(scalesById([1, 2])).toEqual([1.5, 1.5]);

    nativeFontScale.set(1.8);
    act(() => {
      appState.emit('active');
    });
    expect(scalesById([1, 2])).toEqual([1.8, 1.8]);

    renderer.unmount();
  });

  it('re-reads the native scale only when the app becomes active', () => {
    nativeFontScale.set(1);
    const renderer = mount(
      <SystemFontScaleProvider>
        <FontScaleProbe id={1} />
      </SystemFontScaleProvider>
    );

    nativeFontScale.set(1.6);
    act(() => {
      appState.emit('background');
    });
    expect(scalesById([1])).toEqual([1]);

    act(() => {
      appState.emit('active');
    });
    expect(scalesById([1])).toEqual([1.6]);

    renderer.unmount();
  });

  it('reads the resolved layout scale from context instead of the raw live scale', () => {
    const renderer = mount(
      <SystemFontScaleContext.Provider value={2}>
        <LayoutFontScaleContext.Provider value={1.25}>
          <FontScaleProbe id={1} />
          <FontScaleProbe id={2} />
        </LayoutFontScaleContext.Provider>
      </SystemFontScaleContext.Provider>
    );

    expect(scalesById([1, 2])).toEqual([1.25, 1.25]);
    expect(windowDimensions.counts.useWindowDimensions).toBe(0);

    renderer.unmount();
  });

  it('does not re-render consumers on a window resize that leaves the scale unchanged', () => {
    nativeFontScale.set(1.2);
    const renderer = mount(
      <SystemFontScaleProvider>
        <FontScaleProbe id={1} />
        <FontScaleProbe id={2} />
        <FontScaleProbe id={3} />
      </SystemFontScaleProvider>
    );
    const rendersAfterMount = consumerRenders;

    act(() => {
      windowDimensions.set({ width: 500, height: 900 });
    });

    expect(consumerRenders).toBe(rendersAfterMount);
    expect(scalesById([1, 2, 3])).toEqual([1.2, 1.2, 1.2]);

    renderer.unmount();
  });

  it('tracks window font scale without a provider and keeps the system scale null', () => {
    windowDimensions.set({ fontScale: 1.5 });
    const renderer = mount(
      <>
        <FontScaleProbe />
        <SystemFontScaleProbe />
      </>
    );

    expect(scalesById([0])).toEqual([1.5]);
    expect(systemValue).toBeNull();

    act(() => {
      windowDimensions.set({ fontScale: 1.8 });
    });
    expect(scalesById([0])).toEqual([1.8]);

    renderer.unmount();
  });
});
