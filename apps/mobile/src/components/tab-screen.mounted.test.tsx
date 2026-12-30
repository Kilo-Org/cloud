/* eslint-disable max-lines -- the bottom-clearance, viewport-floor and keyboard cases share this file's real ScrollView mock harness */
import { act, createElement, Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MIN_BODY_VIEWPORT } from '@/lib/body-viewport';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';
import {
  getEffectiveTabBarHeight,
  getTabBarIconForwardHeight,
  getTabBarOverlayHeight,
} from '@/lib/tab-bar-layout';
import { type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import {
  clampFrameMargin,
  SheetScrollView,
  TAB_SCREEN_TRAILING_GAP,
  TabScreenScrollView,
  useTabBarBottomPadding,
} from './tab-screen';

const DEFAULT_FONT_SCALE = 1.5;
const layout = vi.hoisted(() => ({
  bottom: 16,
  fontScale: 1.5,
  left: 0,
  right: 0,
  platform: 'android' as 'android' | 'ios',
}));
/**
 * The keyboard motion provider's UI-thread height and settled-transition
 * listeners. Animation frames only move the SharedValue; JS listeners run once
 * per settled transition, mirroring `KeyboardMotionProvider`.
 */
const keyboard = vi.hoisted(() => {
  const shared = {
    get value() {
      keyboard.heightReads += 1;
      return keyboard.height;
    },
    set value(next: number) {
      keyboard.height = next;
    },
  };
  return {
    height: 0,
    heightReads: 0,
    settledHeight: 0,
    shared,
    transitionListeners: new Set<(height: number) => void>(),
  };
});
/** Captures `scrollFocusedInputAboveKeyboard` calls at the module boundary. */
const reveal = vi.hoisted(() => ({ fn: vi.fn() }));

vi.mock('@/components/keyboard-motion-provider', async () => {
  const React = await import('react');
  return {
    useKeyboardMotionHeight: () => keyboard.shared,
    useKeyboardMotionTransition: (listener: (height: number) => void, enabled = true) => {
      const listenerRef = React.useRef(listener);
      React.useEffect(() => {
        listenerRef.current = listener;
      }, [listener]);
      React.useEffect(() => {
        if (!enabled) {
          return undefined;
        }
        const notify = (height: number) => {
          listenerRef.current(height);
        };
        keyboard.transitionListeners.add(notify);
        if (keyboard.settledHeight > 0) {
          notify(keyboard.settledHeight);
        }
        return () => {
          keyboard.transitionListeners.delete(notify);
        };
      }, [enabled]);
    },
  };
});

vi.mock('react-native-reanimated', async () => {
  const React = await import('react');
  function createShared<T>(initial: T) {
    let current = initial;
    return {
      get value(): T {
        return current;
      },
      set value(next: T) {
        current = next;
      },
    };
  }
  return {
    default: { ScrollView: 'ScrollView', View: 'Animated.View' },
    useSharedValue: <T,>(initial: T) => {
      const ref = React.useRef<{ value: T } | undefined>(undefined);
      ref.current ??= createShared(initial);
      return ref.current;
    },
    useAnimatedStyle: (factory: () => { marginBottom?: number }) => {
      const style: Record<string, unknown> = {};
      Object.defineProperty(style, 'marginBottom', {
        enumerable: true,
        get: () => factory().marginBottom,
      });
      return style;
    },
  };
});

vi.mock('@/lib/keyboard-reveal', () => ({
  scrollFocusedInputAboveKeyboard: reveal.fn,
}));

vi.mock('react-native', () => ({
  // Read through a getter: the clearance cases run on the Android bar, the
  // TabScreenScrollView case below on iOS (whose overlay height has no extra
  // Android padding).
  Platform: {
    get OS() {
      return layout.platform;
    },
  },
  ScrollView: 'ScrollView',
  View: 'View',
  I18nManager: { isRTL: false, doLeftAndRightSwapInRTL: true },
  useWindowDimensions: () => ({ height: 320, width: 160, fontScale: layout.fontScale }),
  Keyboard: { addListener: () => ({ remove: () => undefined }) },
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({
    bottom: layout.bottom,
    left: layout.left,
    right: layout.right,
    top: 0,
  }),
}));

function Probe() {
  return createElement('Probe', { padding: useTabBarBottomPadding() });
}

/**
 * The clearance `useTabBarBottomPadding` reserves under a tab-bar context: a
 * boolean is the tabs layout's label decision, `null` is the root stack (no
 * bar), `undefined` is a screen rendered under neither layout.
 */
async function clearanceFor(showLabel: boolean | null | undefined): Promise<number> {
  const probe = createElement(Probe);
  const ui =
    showLabel === undefined
      ? probe
      : createElement(
          TabBarLabelContext,
          { value: showLabel === null ? null : { showLabel, labelLines: 1 } },
          probe
        );
  const mounted = await renderWithProviders(ui);
  try {
    return mounted.renderer.root.findByType('Probe').props.padding as number;
  } finally {
    mounted.unmount();
  }
}

/** A scroll-frame layout event for the reveal test. */
const frame = (width: number, height: number) => ({
  nativeEvent: { layout: { width, height, x: 0, y: 0 } },
});

/** The viewport margin (`marginBottom`) the mounted scroll view reserves. */
function reservedMargin(renderer: ReactTestRenderer): number | undefined {
  const [scroll] = renderer.root.findAllByType('ScrollView', { deep: false });
  const style = scroll?.props.style as ({ marginBottom?: number } | undefined)[];
  return style.find(entry => entry?.marginBottom !== undefined)?.marginBottom;
}

/** Merges the mounted scroll view's style entries the way React Native does. */
function mergedStyleOf(renderer: ReactTestRenderer): Record<string, unknown> {
  const [scroll] = renderer.root.findAllByType('ScrollView', { deep: false });
  const style = scroll?.props.style as (Record<string, unknown> | undefined)[];
  const merged: Record<string, unknown> = {};
  for (const entry of style) {
    if (entry) {
      Object.assign(merged, entry);
    }
  }
  return merged;
}

/** Feeds one frame layout pass through the mounted scroll view's own handler. */
function layoutFrame(renderer: ReactTestRenderer, width: number, height: number) {
  act(() => {
    layoutHandlerOf(renderer)?.(frame(width, height));
  });
}

function layoutHandlerOf(renderer: ReactTestRenderer) {
  const [scroll] = renderer.root.findAllByType('ScrollView', { deep: false });
  return (scroll as { props: { onLayout?: (event: unknown) => void } } | undefined)?.props.onLayout;
}

/** The keyboard motion provider's settled height at mount. */
function setKeyboard(height: number) {
  keyboard.height = Math.max(height, 0);
  keyboard.settledHeight = Math.max(height, 0);
}

/** Settles a keyboard transition the way the provider reports its end. */
function settleKeyboard(height: number) {
  act(() => {
    setKeyboard(height);
    for (const listener of keyboard.transitionListeners) {
      listener(Math.max(height, 0));
    }
  });
}

beforeEach(() => {
  // The reveal fires through a 400ms settle timer; fake timers drive it.
  vi.useFakeTimers();
  keyboard.heightReads = 0;
});

afterEach(() => {
  layout.bottom = 16;
  layout.fontScale = DEFAULT_FONT_SCALE;
  layout.left = 0;
  layout.right = 0;
  layout.platform = 'android';
  keyboard.height = 0;
  keyboard.heightReads = 0;
  keyboard.settledHeight = 0;
  keyboard.transitionListeners.clear();
  reveal.fn.mockClear();
  vi.useRealTimers();
});

describe('tab screen bottom clearance', () => {
  it('follows the published label decision, not just the font scale', async () => {
    // At 1.5 the font-scale rule alone keeps the labels (the default answer);
    // the width rule dropped them, so the clearance must match the compact bar.
    await expect(clearanceFor(false)).resolves.toBe(
      getTabBarIconForwardHeight(layout.bottom, 'android') + TAB_SCREEN_TRAILING_GAP
    );
  });

  it('keeps the label-inclusive height when the layout keeps the labels', async () => {
    await expect(clearanceFor(true)).resolves.toBe(
      getTabBarOverlayHeight({
        bottomInset: layout.bottom,
        platform: 'android',
        fontScale: layout.fontScale,
      }) + TAB_SCREEN_TRAILING_GAP
    );
  });

  it('clears only the safe-area inset on a root-stack screen', async () => {
    // The root stack draws no bar under its own screens, so their content
    // clears the inset alone; a bar's height here would leave a blank strip.
    layout.fontScale = 2.5;
    await expect(clearanceFor(null)).resolves.toBe(layout.bottom + TAB_SCREEN_TRAILING_GAP);
  });

  it('keeps the font-scale rule for a screen rendered under neither layout', async () => {
    layout.fontScale = 1.5;
    await expect(clearanceFor(undefined)).resolves.toBe(
      getTabBarOverlayHeight({
        bottomInset: layout.bottom,
        platform: 'android',
        fontScale: layout.fontScale,
      }) + TAB_SCREEN_TRAILING_GAP
    );
  });
});

describe('TabScreenScrollView', () => {
  it('ends the viewport at the tab bar top and keeps the final gap inside the content', async () => {
    // The bar is 84pt here (50pt base + the 34pt bottom inset), and the viewport
    // must end at its top edge so a section header at the content edge is inset
    // above the bar. Insetting it by the extra 16pt gap cut the dark landscape
    // Home EXPLORE header mid-text 16pt above the bar (landscape spot defect e1).
    layout.platform = 'ios';
    layout.bottom = 34;
    layout.fontScale = 1;
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        TabBarLabelContext,
        { value: { showLabel: true, labelLines: 1 } },
        createElement(TabScreenScrollView, null, createElement('Content'))
      )
    );
    const findByType = (type: string) =>
      renderer.root.findAll(node => typeof node.type === 'string' && node.type === type);
    const scroll = findByType('ScrollView')[0];

    expect(scroll?.props.style).toEqual([undefined, { marginBottom: 84 }, undefined]);
    // The final gap is breathing room for the last row, so it rides on a
    // trailing spacer inside the scroll content instead of on the viewport.
    const childTypes = scroll?.children.map(child =>
      typeof child === 'string' ? child : child.type
    );
    expect(childTypes).toEqual(['Content', 'View']);
    const [spacer] = findByType('View');
    expect(spacer?.props.style).toEqual({ height: 16 });
    unmount();
  });

  it('ends the viewport at the safe-area inset on a root-stack screen', async () => {
    // No tabs navigator above this screen means no bar to end above, so the
    // viewport clears the bottom inset alone instead of leaving a bar-height
    // blank strip under the last row.
    layout.platform = 'ios';
    layout.bottom = 34;
    layout.fontScale = 1;
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        TabBarLabelContext,
        { value: null },
        createElement(TabScreenScrollView, null, createElement('Content'))
      )
    );
    const [scroll] = renderer.root.findAllByType('ScrollView', { deep: false });
    expect(scroll?.props.style).toEqual([undefined, { marginBottom: 34 }, undefined]);
    unmount();
  });
});

describe('TabScreenScrollView viewport floor', () => {
  // iOS, no bottom inset, font scale 1: the bar is its 50pt base, so the band
  // below is exact and easy to read.
  const BAND = 50;

  it('keeps the whole tab-bar band while the window has room for it', async () => {
    layout.platform = 'ios';
    layout.bottom = 0;
    layout.fontScale = 1;
    const { renderer, unmount } = await renderWithProviders(
      createElement(TabScreenScrollView, null, createElement('Content'))
    );
    layoutFrame(renderer, 874, 600);
    expect(reservedMargin(renderer)).toBe(BAND);
    layoutFrame(renderer, 402, 300);
    expect(reservedMargin(renderer)).toBe(BAND);
    unmount();
  });

  it('clamps the band so a collapsed viewport becomes scrollable', async () => {
    // The reported short landscape window: the band is a margin on a flex-1
    // frame, so a 100pt screen with 54pt of band first reports a 0pt frame and
    // nothing on the screen can be reached. The floor releases band until 88pt
    // of viewport is left.
    layout.platform = 'ios';
    layout.bottom = 0;
    layout.fontScale = 1;
    const { renderer, unmount } = await renderWithProviders(
      createElement(TabScreenScrollView, null, createElement('Content'))
    );
    layoutFrame(renderer, 402, 0);
    expect(reservedMargin(renderer)).toBe(0);
    // The next pass measures the room the released band exposed.
    layoutFrame(renderer, 402, 100);
    expect(reservedMargin(renderer)).toBe(12);
    // Settled: the frame keeps the floor and the band no longer moves.
    layoutFrame(renderer, 402, 88);
    expect(reservedMargin(renderer)).toBe(12);
    unmount();
  });

  it('restores the whole band once the window grows again', async () => {
    layout.platform = 'ios';
    layout.bottom = 0;
    layout.fontScale = 1;
    const { renderer, unmount } = await renderWithProviders(
      createElement(TabScreenScrollView, null, createElement('Content'))
    );
    layoutFrame(renderer, 402, 0);
    expect(reservedMargin(renderer)).toBe(0);
    layoutFrame(renderer, 402, 100);
    expect(reservedMargin(renderer)).toBe(12);
    layoutFrame(renderer, 874, 600);
    expect(reservedMargin(renderer)).toBe(BAND);
    unmount();
  });

  it('floors the viewport under a keyboard taller than the frame', async () => {
    // The IME band collapses the frame the same way in a short landscape
    // window. The floor releases band until an 88pt strip of content is left,
    // instead of the screen showing nothing at all while the user types.
    layout.platform = 'ios';
    layout.bottom = 0;
    layout.fontScale = 1;
    setKeyboard(300);
    const { renderer, unmount } = await renderWithProviders(
      createElement(TabScreenScrollView, null, createElement('Content'))
    );
    layoutFrame(renderer, 402, 0);
    expect(reservedMargin(renderer)).toBe(212);
    // A 300pt frame is the wrapper the released band exposed; the band settles
    // at the floor instead of shrinking further.
    layoutFrame(renderer, 402, 88);
    expect(reservedMargin(renderer)).toBe(212);
    unmount();
  });
  it('keeps the floor in front of the safe-area band on a root-stack screen', async () => {
    // A root-stack screen draws no bar, so its band is the bottom inset alone.
    // The floor still never reserves more than the room the screen has.
    layout.platform = 'ios';
    layout.bottom = 34;
    layout.fontScale = 1;
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        TabBarLabelContext,
        { value: null },
        createElement(TabScreenScrollView, null, createElement('Content'))
      )
    );
    layoutFrame(renderer, 402, 166);
    expect(reservedMargin(renderer)).toBe(34);
    // A room shorter than the floor releases the inset instead of overflowing.
    layoutFrame(renderer, 402, 0);
    expect(reservedMargin(renderer)).toBe(0);
    unmount();
  });

  it('re-reserves the keyboard band from the measured room, not the tab-bar clamp', async () => {
    // The room is what is kept: a limit derived from the tab-bar band outlives
    // the band and truncates the IME reservation, leaving the focused field
    // under the keyboard with no scroll range (the frame keeps the same height,
    // so no layout event would correct it).
    layout.platform = 'ios';
    layout.bottom = 0;
    layout.fontScale = 1;
    const { renderer, unmount } = await renderWithProviders(
      createElement(TabScreenScrollView, null, createElement('Content'))
    );
    // A 200pt window first collapses the frame under the tab-bar band.
    layoutFrame(renderer, 402, 0);
    expect(reservedMargin(renderer)).toBe(0);
    layoutFrame(renderer, 402, 200);
    expect(reservedMargin(renderer)).toBe(BAND);
    keyboard.height = 300;
    // The IME band is reserved up to the floor: 200 - 88, not the tab-bar band.
    expect(reservedMargin(renderer)).toBe(112);
    layoutFrame(renderer, 402, 88);
    expect(reservedMargin(renderer)).toBe(112);
    unmount();
  });
});

describe('SheetScrollView', () => {
  it('ends a sheet body at the tab bar top so no control is parked under the bar', async () => {
    // A route sheet opened from a tab reaches the window bottom, and the bar is
    // drawn over it: the daily-limit sheet's Save button sat inside the bar's
    // band and a tap on it selected a tab. The viewport has to stop at the bar's
    // top edge, so the sheet's last control can never be drawn or tapped there.
    layout.platform = 'android';
    layout.bottom = 16;
    layout.fontScale = 1.5;
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        SheetScrollView,
        { style: { backgroundColor: '#000' } },
        createElement('Content')
      )
    );
    const [scroll] = renderer.root.findAllByType('ScrollView', { deep: false });

    const band = getEffectiveTabBarHeight({
      bottomInset: 16,
      platform: 'android',
      fontScale: 1.5,
    });
    expect(scroll?.props.style).toEqual([
      { backgroundColor: '#000' },
      { marginBottom: band },
      undefined,
    ]);
    // The 16pt breathing room rides on a trailing spacer, as on a tab screen.
    const childTypes = scroll?.children.map(child =>
      typeof child === 'string' ? child : child.type
    );
    expect(childTypes).toEqual(['Content', 'View']);
    // Once the sheet reports its own room the margin is the band clamped to it:
    // a tall room keeps the whole band, a collapsed one gives up the overflow.
    layoutFrame(renderer, 402, 320);
    expect(reservedMargin(renderer)).toBe(band);
    layoutFrame(renderer, 402, 0);
    expect(reservedMargin(renderer)).toBe(Math.max(0, band - MIN_BODY_VIEWPORT));
    unmount();
  });

  it('reserves the IME in the frame on Android while the tab bar is hidden', async () => {
    layout.platform = 'android';
    layout.bottom = 16;
    layout.fontScale = 1;
    setKeyboard(300);
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        SheetScrollView,
        { automaticallyAdjustKeyboardInsets: true },
        createElement('Content')
      )
    );
    const [scroll] = renderer.root.findAllByType('ScrollView', { deep: false });

    expect(scroll?.props.style).toEqual([undefined, { marginBottom: 300 }, undefined]);
    expect(scroll?.props.automaticallyAdjustKeyboardInsets).toBe(true);
    // A room tall enough for the IME and the floor keeps the whole band.
    layoutFrame(renderer, 402, 400);
    expect(reservedMargin(renderer)).toBe(300);
    unmount();
  });

  it('floors the sheet viewport when the keyboard takes the whole room', async () => {
    // A half-detent sheet with the keyboard up: the room is 300pt (a 300pt
    // keyboard over a 300pt frame), so the first pass reports a collapsed body
    // and the raw band would leave no viewport at all. The margin settles at
    // 300 - MIN_BODY_VIEWPORT, and the next layout reports the 88pt body that
    // margin leaves, so the floor is what stays on screen.
    layout.platform = 'android';
    layout.fontScale = 1;
    layout.bottom = 0;
    setKeyboard(300);
    const { renderer, unmount } = await renderWithProviders(
      createElement(SheetScrollView, null, createElement('Content'))
    );
    layoutFrame(renderer, 402, 0);
    layoutFrame(renderer, 402, 88);
    expect(reservedMargin(renderer)).toBe(300 - MIN_BODY_VIEWPORT);
    unmount();
  });

  it('does not reserve tab-bar space for an iOS formSheet', async () => {
    layout.platform = 'ios';
    layout.bottom = 34;
    layout.fontScale = 1;
    setKeyboard(300);
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        SheetScrollView,
        { automaticallyAdjustKeyboardInsets: true },
        createElement('Content')
      )
    );
    const [scroll] = renderer.root.findAllByType('ScrollView', { deep: false });

    expect(scroll?.props.style).toEqual([undefined, { marginBottom: 0 }, undefined]);
    expect(scroll?.props.automaticallyAdjustKeyboardInsets).toBe(true);
    // The iOS form sheet owns its keyboard insets; the worklet never reads the
    // keyboard height.
    expect(keyboard.heightReads).toBe(0);
    unmount();
  });
});

describe('TabScreenScrollView keyboard occlusion', () => {
  it('replaces the tab-bar band with the IME occlusion so the two never stack', async () => {
    layout.platform = 'android';
    layout.bottom = 16;
    layout.fontScale = 1.5;
    setKeyboard(300);
    const { renderer, unmount } = await renderWithProviders(
      createElement(TabScreenScrollView, null, createElement('Content'))
    );
    const [scroll] = renderer.root.findAllByType('ScrollView', { deep: false });
    expect(scroll?.props.style).toEqual([undefined, { marginBottom: 300 }, undefined]);
    unmount();
  });

  it('reserves the IME in the frame even when an iOS caller opts into the native inset', async () => {
    // `automaticallyAdjustKeyboardInsets` reserves the IME natively, but its
    // scroll reveal does not clamp programmatic scrolls to the keyboard top —
    // focused content stayed under the IME with no scroll range to drag it
    // clear. The wrapper reserves the occlusion in the frame itself and drops
    // the prop, so the viewport always ends at the IME's top edge.
    layout.platform = 'ios';
    layout.bottom = 34;
    layout.fontScale = 1;
    setKeyboard(300);
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        TabScreenScrollView,
        { automaticallyAdjustKeyboardInsets: true },
        createElement('Content')
      )
    );
    const [scroll] = renderer.root.findAllByType('ScrollView', { deep: false });
    expect(scroll?.props.style).toEqual([undefined, { marginBottom: 300 }, undefined]);
    expect(scroll?.props.automaticallyAdjustKeyboardInsets).toBe(false);
    unmount();
  });

  it('reports the reserved occlusion and defaults keyboardShouldPersistTaps', async () => {
    layout.platform = 'android';
    setKeyboard(250);
    const reports: number[] = [];
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        TabScreenScrollView,
        {
          onKeyboardOcclusionChange: (occlusion: number) => {
            reports.push(occlusion);
          },
        },
        createElement('Content')
      )
    );
    const [scroll] = renderer.root.findAllByType('ScrollView', { deep: false });
    expect(scroll?.props.keyboardShouldPersistTaps).toBe('handled');
    expect(reports.at(-1)).toBe(250);
    unmount();
  });

  it('honours an explicit keyboardShouldPersistTaps', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        TabScreenScrollView,
        { keyboardShouldPersistTaps: 'never' },
        createElement('Content')
      )
    );
    const [scroll] = renderer.root.findAllByType('ScrollView', { deep: false });
    expect(scroll?.props.keyboardShouldPersistTaps).toBe('never');
    unmount();
  });

  it('updates the keyboard band on the UI thread without JS renders or per-frame reports', async () => {
    layout.platform = 'ios';
    layout.bottom = 0;
    layout.fontScale = 1;
    const reports: number[] = [];
    let commits = 0;
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        Profiler,
        {
          id: 'tab-screen-scroll',
          onRender: () => {
            commits += 1;
          },
        },
        createElement(
          TabScreenScrollView,
          {
            onKeyboardOcclusionChange: (occlusion: number) => {
              reports.push(occlusion);
            },
          },
          createElement('Content')
        )
      )
    );
    layoutFrame(renderer, 402, 600);
    const commitsBefore = commits;
    const layoutHandler = layoutHandlerOf(renderer);
    const [scroll] = renderer.root.findAllByType('ScrollView', { deep: false });
    const scrollHandler = (scroll as { props: { onScroll?: unknown } }).props.onScroll;

    // Each animation frame only moves the UI-thread SharedValue; reading the
    // animated style worklet sees the new margin without a React render.
    for (const height of [20, 90, 180, 260, 300]) {
      keyboard.height = height;
      expect(reservedMargin(renderer)).toBe(height);
    }

    expect(commits).toBe(commitsBefore);
    expect(reports).toEqual([]);
    expect(reveal.fn).not.toHaveBeenCalled();
    expect(layoutHandlerOf(renderer)).toBe(layoutHandler);
    const [scrollAfter] = renderer.root.findAllByType('ScrollView', { deep: false });
    expect((scrollAfter as { props: { onScroll?: unknown } }).props.onScroll).toBe(scrollHandler);

    // One settled transition reports once and arms the single reveal timer.
    settleKeyboard(300);
    expect(reports).toEqual([300]);
    expect(reveal.fn).not.toHaveBeenCalled();
    await act(async () => {
      await Promise.resolve(vi.advanceTimersByTime(400));
    });
    expect(reveal.fn).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('re-reveals on a height-only settled change and cancels the reveal when the keyboard closes', async () => {
    layout.platform = 'ios';
    layout.bottom = 0;
    layout.fontScale = 1;
    const reports: number[] = [];
    const { unmount } = await renderWithProviders(
      createElement(
        TabScreenScrollView,
        {
          onKeyboardOcclusionChange: (occlusion: number) => {
            reports.push(occlusion);
          },
        },
        createElement('Content')
      )
    );

    settleKeyboard(300);
    settleKeyboard(0);
    await act(async () => {
      await Promise.resolve(vi.advanceTimersByTime(400));
    });
    expect(reports).toEqual([300, 0]);
    expect(reveal.fn).not.toHaveBeenCalled();

    // A height-only settled change while open re-arms the reveal.
    settleKeyboard(220);
    await act(async () => {
      await Promise.resolve(vi.advanceTimersByTime(400));
    });
    expect(reveal.fn).toHaveBeenCalledTimes(1);
    settleKeyboard(280);
    await act(async () => {
      await Promise.resolve(vi.advanceTimersByTime(400));
    });
    expect(reveal.fn).toHaveBeenCalledTimes(2);
    expect(reports).toEqual([300, 0, 220, 280]);
    unmount();
  });

  it('keeps the short-window floor and the tab-bar replacement through the worklet', () => {
    expect(clampFrameMargin(0, null)).toBe(0);
    expect(clampFrameMargin(-8, 400)).toBe(0);
    expect(clampFrameMargin(300, null)).toBe(300);
    expect(clampFrameMargin(300, 400)).toBe(300);
    expect(clampFrameMargin(300, 200)).toBe(112);
    expect(clampFrameMargin(50, 40)).toBe(0);
  });

  it('drops the side margins when the side insets go away', async () => {
    layout.left = 44;
    layout.right = 20;
    const ui = createElement(TabScreenScrollView, null, createElement('Content'));
    const { renderer, unmount } = await renderWithProviders(ui);
    expect(mergedStyleOf(renderer)).toMatchObject({ marginLeft: 44, marginRight: 20 });

    layout.left = 0;
    layout.right = 0;
    act(() => {
      renderer.update(createElement(TabScreenScrollView, null, createElement('Content')));
    });
    expect(mergedStyleOf(renderer)).not.toHaveProperty('marginLeft');
    expect(mergedStyleOf(renderer)).not.toHaveProperty('marginRight');
    unmount();
  });

  it('keeps caller horizontal margins when the side insets are zero', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        TabScreenScrollView,
        { style: { marginHorizontal: 12 } },
        createElement('Content')
      )
    );
    const mergedStyle = mergedStyleOf(renderer);
    expect(mergedStyle).toMatchObject({ marginHorizontal: 12 });
    expect(typeof mergedStyle.marginBottom).toBe('number');
    expect(mergedStyle).not.toHaveProperty('marginLeft');
    expect(mergedStyle).not.toHaveProperty('marginRight');
    unmount();
  });

  it('re-reveals the focused input when the IME opens and when the frame re-lays out', async () => {
    // Two re-layouts leave the focused row (and whatever sits under it) parked
    // behind the IME, with no scroll slack to drag it clear:
    // - the IME opening: the keyboard animation re-insets the content without a
    //   layout event, and the native focus reveal can leave the field covered,
    // - a rotation while the field stays focused: the native inset reveal runs
    //   on focus only. Both re-run the reveal once the transition has landed.
    layout.platform = 'ios';
    layout.bottom = 34;
    layout.fontScale = 1;
    setKeyboard(300);
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        TabScreenScrollView,
        { automaticallyAdjustKeyboardInsets: true },
        createElement('Content')
      )
    );
    const [scroll] = renderer.root.findAllByType('ScrollView', { deep: false });
    const layoutHandler = (scroll as { props: { onLayout?: (event: unknown) => void } }).props
      .onLayout;
    expect(layoutHandler).toBeTypeOf('function');
    // The IME opening (keyboard state reaches 300 at mount) schedules the
    // reveal; it fires once the transition has landed.
    await act(async () => {
      await Promise.resolve(vi.advanceTimersByTime(400));
    });
    expect(reveal.fn).toHaveBeenCalledTimes(1);
    // An initial frame layout, then a size change with the IME up reschedules;
    // the timer defers past the stale-geometry layout.
    layoutHandler?.(frame(874, 402));
    layoutHandler?.(frame(402, 874));
    await act(async () => {
      await Promise.resolve(vi.advanceTimersByTime(400));
    });
    expect(reveal.fn).toHaveBeenCalledTimes(2);
    // Same-size layout pass: no reveal.
    layoutHandler?.(frame(402, 874));
    await act(async () => {
      await Promise.resolve(vi.advanceTimersByTime(400));
    });
    expect(reveal.fn).toHaveBeenCalledTimes(2);
    unmount();
    // The keyboard-open trigger is universal now: a frame-margin caller
    // (Android) with the IME up schedules too, and a same-size layout on it
    // changes nothing.
    const plain = await renderWithProviders(
      createElement(TabScreenScrollView, null, createElement('Content'))
    );
    const [plainScroll] = plain.renderer.root.findAllByType('ScrollView', { deep: false });
    const plainHandler = (plainScroll as { props: { onLayout?: (event: unknown) => void } }).props
      .onLayout;
    expect(plainHandler).toBeTypeOf('function');
    plainHandler?.(frame(874, 402));
    plainHandler?.(frame(874, 402));
    await act(async () => {
      await Promise.resolve(vi.advanceTimersByTime(400));
    });
    expect(reveal.fn).toHaveBeenCalledTimes(3);
    plain.unmount();
  });
});
