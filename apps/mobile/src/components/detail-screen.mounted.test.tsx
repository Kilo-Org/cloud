/* eslint-disable typescript-eslint/no-deprecated -- DOM-free mounted React Native regression test. */
import { type ComponentProps, createElement, type ElementType, type ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { DetailScreenScrollView } from './detail-screen';

// The overview's band under its tab selector measured 56 dp on a 17.5 dp
// section rhythm: `RefreshProgress` is the content's first child, so the
// caller's container gap lands after it, and under reduced motion its `h-9`
// reserve is added on top of that gap whether or not a pull is in flight.
const motion = vi.hoisted(() => ({ reducedMotion: false }));
const platform = vi.hoisted(() => ({ OS: 'android' as 'android' | 'ios' }));
const keyboardMotion = vi.hoisted(() => ({ value: 0 }));
const reanimated = vi.hoisted(() => ({
  styleFactory: undefined as (() => { marginBottom?: number }) | undefined,
}));
const reveal = vi.hoisted(() => ({
  scrollFocusedInputAboveKeyboard:
    vi.fn<(options: { occlusionRef: { current: number } }) => void>(),
}));
const insets = vi.hoisted(() => ({ sideStyle: undefined as Record<string, unknown> | undefined }));
const keyboardStore = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    state: { height: 0, isVisible: false },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setHeight: (height: number) => {
      keyboardStore.state = { height, isVisible: height > 0 };
      for (const listener of listeners) {
        listener();
      }
    },
    reset: () => {
      keyboardStore.state = { height: 0, isVisible: false };
    },
  };
});

vi.mock('react-native', () => ({
  Platform: platform,
  ScrollView: 'ScrollView',
  useColorScheme: () => 'light',
  View: 'View',
  useWindowDimensions: () => ({ width: 411, height: 914, scale: 2.625, fontScale: 1 }),
}));
vi.mock('react-native-keyboard-controller', async () => {
  const React = await import('react');
  return {
    useKeyboardState: (selector?: (state: { height: number; isVisible: boolean }) => unknown) => {
      const read = () => {
        const snapshot = keyboardStore.state;
        return selector ? selector(snapshot) : snapshot;
      };
      return React.useSyncExternalStore(keyboardStore.subscribe, read, read);
    },
  };
});
vi.mock('react-native-reanimated', () => ({
  default: { ScrollView: 'Animated.ScrollView' },
  useAnimatedStyle: (factory: () => { marginBottom?: number }) => {
    reanimated.styleFactory = factory;
    return factory();
  },
}));
vi.mock('@/components/keyboard-motion-provider', () => ({
  useKeyboardMotionHeight: () => keyboardMotion,
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/keyboard-reveal', () => ({
  scrollFocusedInputAboveKeyboard: reveal.scrollFocusedInputAboveKeyboard,
}));
vi.mock('@/lib/screen-insets', () => ({
  useDetailScreenBottomPadding: () => 0,
  useSideInsetMarginStyle: () => insets.sideStyle,
}));
vi.mock('@/lib/a11y/motion-context', () => ({
  useProvidedMotionPolicy: () => ({
    reducedMotion: motion.reducedMotion,
    scrollAnimated: !motion.reducedMotion,
  }),
}));
vi.mock('@/components/ui/icons', () => ({ Loader2: 'Loader2' }));

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  motion.reducedMotion = false;
  platform.OS = 'android';
  keyboardMotion.value = 0;
  keyboardStore.reset();
  reanimated.styleFactory = undefined;
  reveal.scrollFocusedInputAboveKeyboard.mockReset();
  insets.sideStyle = undefined;
  vi.useRealTimers();
});

const refreshControl = createElement('RefreshControl', { refreshing: false });

function mountScroll(
  props: ComponentProps<typeof DetailScreenScrollView> = {}
): TestRenderer.ReactTestInstance {
  const { children, ...rest } = props;
  act(() => {
    renderer = TestRenderer.create(
      createElement(DetailScreenScrollView, rest, children ?? createElement('FirstBlock'))
    );
  });
  if (!renderer) {
    throw new Error('the scroll view did not mount');
  }
  return renderer.root.findByType('Animated.ScrollView' as ElementType);
}

function renderBand(props: {
  overlayRefreshProgress?: boolean;
  children?: ReactElement;
}): TestRenderer.ReactTestInstance {
  return mountScroll({
    contentContainerClassName: 'gap-5 px-4 pt-3',
    refreshControl,
    ...(props.overlayRefreshProgress === undefined
      ? {}
      : { overlayRefreshProgress: props.overlayRefreshProgress }),
    children: props.children ?? createElement('FirstBlock'),
  });
}

function layoutEvent(width: number, height: number) {
  return { nativeEvent: { layout: { width, height } } };
}

function callOnLayout(scroll: TestRenderer.ReactTestInstance, width: number, height: number): void {
  const onLayout = scroll.props.onLayout as
    | ((event: ReturnType<typeof layoutEvent>) => void)
    | undefined;
  onLayout?.(layoutEvent(width, height));
}

function styleValue(style: unknown, key: string): unknown {
  if (Array.isArray(style)) {
    for (const entry of style) {
      const value = styleValue(entry, key);
      if (value !== undefined) {
        return value;
      }
    }
    return undefined;
  }
  if (style !== null && typeof style === 'object') {
    return (style as Record<string, unknown>)[key];
  }
  return undefined;
}

describe('DetailScreenScrollView refresh band placement', () => {
  it('reserves the reduced-motion band in the content flow by default', () => {
    // Every existing caller keeps the band as a flex sibling: the container's
    // gap still follows it and its 31.5 dp reserve still pushes the content.
    motion.reducedMotion = true;
    const scroll = renderBand({});

    const first = scroll.children[0] as TestRenderer.ReactTestInstance;
    // The band is the content's first child in flow; the composite's only
    // rendered node is the reserved `h-9` View.
    expect(first.type).not.toBe('View');
    const band = first.children[0] as TestRenderer.ReactTestInstance;
    expect(band.props.className).toBe('h-9 items-center justify-center');
    expect(scroll.children[1]).toMatchObject({ type: 'FirstBlock' });
  });

  it('takes the band out of the flow when the caller overlays it', () => {
    // Out of flow, the band contributes neither a gap row nor the 31.5 dp
    // reserve, so the first child sits at the caller's own top padding in both
    // motion modes; the static spinner still paints over it during a pull.
    motion.reducedMotion = true;
    const scroll = renderBand({ overlayRefreshProgress: true });

    const overlay = scroll.children[0] as TestRenderer.ReactTestInstance;
    expect(overlay.type).toBe('View');
    expect(overlay.props.className).toBe('absolute inset-x-0 top-0');
    expect(overlay.props.pointerEvents).toBe('none');
    expect((overlay.children[0] as TestRenderer.ReactTestInstance).children[0]).toMatchObject({
      props: { className: 'h-9 items-center justify-center' },
    });
    expect(scroll.children[1]).toMatchObject({ type: 'FirstBlock' });
    expect(scroll.props.overlayRefreshProgress).toBeUndefined();
  });

  it('renders no band without a refresh control', () => {
    motion.reducedMotion = true;
    act(() => {
      renderer = TestRenderer.create(
        createElement(
          DetailScreenScrollView,
          { contentContainerClassName: 'gap-5 px-4 pt-3', overlayRefreshProgress: true },
          createElement('FirstBlock')
        )
      );
    });
    if (!renderer) {
      throw new Error('the scroll view did not mount');
    }
    const scroll = renderer.root.findByType('Animated.ScrollView' as ElementType);
    expect(scroll.children[0]).toMatchObject({ type: 'FirstBlock' });
  });
});

describe('DetailScreenScrollView keyboard inset', () => {
  it.each([
    { label: 'Android callers', platformOS: 'android' as const, nativeInset: true },
    {
      label: 'iOS callers without native insets',
      platformOS: 'ios' as const,
      nativeInset: undefined,
    },
  ])(
    '$label keep the inset on the UI thread without re-rendering',
    ({ platformOS, nativeInset }) => {
      platform.OS = platformOS;
      keyboardMotion.value = 140;
      insets.sideStyle = { marginLeft: 8 };
      const scroll = mountScroll({
        style: { flex: 1 },
        ...(nativeInset ? { automaticallyAdjustKeyboardInsets: true } : {}),
      });

      expect(scroll.props.automaticallyAdjustKeyboardInsets).toBe(false);
      expect(styleValue(scroll.props.style, 'marginBottom')).toBe(140);
      expect(styleValue(scroll.props.style, 'marginLeft')).toBe(8);
      const propsAtMount = scroll.props;
      const onLayout = scroll.props.onLayout;
      const onScroll = scroll.props.onScroll;
      const animatedStyle = reanimated.styleFactory;
      expect(animatedStyle).toBeDefined();

      act(() => {
        keyboardStore.setHeight(300);
      });
      expect(scroll.props).toBe(propsAtMount);
      expect(scroll.props.onLayout).toBe(onLayout);
      expect(scroll.props.onScroll).toBe(onScroll);

      keyboardMotion.value = 320;
      expect(animatedStyle?.().marginBottom).toBe(320);
      keyboardMotion.value = -40;
      expect(animatedStyle?.().marginBottom).toBe(0);
      expect(scroll.props).toBe(propsAtMount);

      act(() => {
        keyboardStore.setHeight(410);
      });
      expect(scroll.props).toBe(propsAtMount);
      expect(reveal.scrollFocusedInputAboveKeyboard).not.toHaveBeenCalled();
    }
  );

  it('keeps handler references stable across keyboard height frames on iOS native insets', () => {
    platform.OS = 'ios';
    const scroll = mountScroll({ automaticallyAdjustKeyboardInsets: true });

    act(() => {
      keyboardStore.setHeight(300);
      keyboardMotion.value = 300;
    });
    const propsAfterOpen = scroll.props;
    const onLayout = scroll.props.onLayout;
    const onScroll = scroll.props.onScroll;

    act(() => {
      keyboardStore.setHeight(310);
      keyboardStore.setHeight(320);
    });
    keyboardMotion.value = 320;
    expect(scroll.props).toBe(propsAfterOpen);
    expect(scroll.props.onLayout).toBe(onLayout);
    expect(scroll.props.onScroll).toBe(onScroll);
    expect(reanimated.styleFactory?.().marginBottom).toBe(320);
  });

  it('schedules the focused-input reveal on open and resize using the live clamped height', () => {
    vi.useFakeTimers();
    platform.OS = 'ios';
    const scroll = mountScroll({ automaticallyAdjustKeyboardInsets: true });
    expect(reveal.scrollFocusedInputAboveKeyboard).not.toHaveBeenCalled();

    act(() => {
      keyboardStore.setHeight(300);
      keyboardMotion.value = 300;
    });
    const propsAfterOpen = scroll.props;
    act(() => {
      keyboardStore.setHeight(310);
    });
    keyboardMotion.value = 320;
    expect(scroll.props).toBe(propsAfterOpen);

    act(() => {
      vi.advanceTimersByTime(399);
    });
    expect(reveal.scrollFocusedInputAboveKeyboard).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(reveal.scrollFocusedInputAboveKeyboard).toHaveBeenCalledTimes(1);
    expect(reveal.scrollFocusedInputAboveKeyboard.mock.calls[0]?.[0].occlusionRef.current).toBe(
      320
    );

    act(() => {
      callOnLayout(scroll, 411, 914);
    });
    expect(reveal.scrollFocusedInputAboveKeyboard).toHaveBeenCalledTimes(1);

    act(() => {
      callOnLayout(scroll, 411, 700);
    });
    keyboardMotion.value = 340;
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(reveal.scrollFocusedInputAboveKeyboard).toHaveBeenCalledTimes(2);
    expect(reveal.scrollFocusedInputAboveKeyboard.mock.calls[1]?.[0].occlusionRef.current).toBe(
      340
    );
  });
});
