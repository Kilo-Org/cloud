/* eslint-disable max-lines -- the bottom-clearance, viewport-floor and keyboard cases share this file's real ScrollView mock harness */
import { act, createElement } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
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
  SheetScrollView,
  TAB_SCREEN_TRAILING_GAP,
  TabScreenScrollView,
  useTabBarBottomPadding,
} from './tab-screen';

const DEFAULT_FONT_SCALE = 1.5;
const layout = vi.hoisted(() => ({
  bottom: 16,
  fontScale: 1.5,
  platform: 'android' as 'android' | 'ios',
}));
/** The window the mounted scroll view lays its frame out in, as a rotation changes it. */
const windowState = vi.hoisted(() => ({ height: 320 }));
/**
 * The provider's UI-thread keyboard height/progress plus its settled-transition
 * listeners, which the real provider calls once per transition end — never per
 * animation frame.
 */
const keyboardMotion = vi.hoisted(() => ({
  height: { value: 0 },
  progress: { value: 0 },
  settledHeight: 0,
  transitionListeners: new Set<(height: number) => void>(),
}));
/** Captures every `useAnimatedStyle` factory so a frame update runs on the UI thread. */
const reanimated = vi.hoisted(() => ({
  styleFactories: [] as (() => Record<string, unknown>)[],
}));
/** Captures `scrollFocusedInputAboveKeyboard` calls at the module boundary. */
const reveal = vi.hoisted(() => ({ fn: vi.fn() }));

vi.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { ScrollView: 'Animated.ScrollView', View: 'Animated.View' },
  useAnimatedStyle: (factory: () => Record<string, unknown>) => {
    reanimated.styleFactories.push(factory);
    return factory();
  },
}));

vi.mock('@/components/keyboard-motion-provider', async () => {
  const React = await import('react');
  return {
    useKeyboardMotionHeight: () => keyboardMotion.height,
    useKeyboardMotionProgress: () => keyboardMotion.progress,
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
        keyboardMotion.transitionListeners.add(notify);
        if (keyboardMotion.settledHeight > 0) {
          notify(keyboardMotion.settledHeight);
        }
        return () => {
          keyboardMotion.transitionListeners.delete(notify);
        };
      }, [enabled]);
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
  useWindowDimensions: () => ({
    height: windowState.height,
    width: 160,
    fontScale: layout.fontScale,
  }),
  Keyboard: { addListener: () => ({ remove: () => undefined }) },
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: layout.bottom, left: 0, right: 0, top: 0 }),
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
  const [scroll] = renderer.root.findAllByType('Animated.ScrollView', { deep: false });
  const style = scroll?.props.style as [{ marginBottom?: number } | undefined];
  return style.at(-1)?.marginBottom;
}

/** The margin the latest animated-style factory produces from the live shared values. */
function liveMargin(): number | undefined {
  const factory = reanimated.styleFactories.at(-1);
  if (factory === undefined) {
    throw new Error('no animated style factory was captured');
  }
  const marginBottom = factory().marginBottom;
  return typeof marginBottom === 'number' ? marginBottom : undefined;
}

/** Moves the UI-thread shared values without notifying the JS transition listeners. */
function animateKeyboard(height: number, progress: number) {
  keyboardMotion.height.value = height;
  keyboardMotion.progress.value = progress;
}

/** Lands a keyboard transition at `height`, notifying the JS listeners once. */
function settleKeyboard(height: number) {
  keyboardMotion.height.value = height;
  keyboardMotion.progress.value = height > 0 ? 1 : 0;
  keyboardMotion.settledHeight = height;
  for (const listener of keyboardMotion.transitionListeners) {
    listener(height);
  }
}

/** Feeds one frame layout pass through the mounted scroll view's own handler. */
function layoutFrame(renderer: ReactTestRenderer, width: number, height: number) {
  act(() => {
    layoutHandlerOf(renderer)?.(frame(width, height));
  });
}

function layoutHandlerOf(renderer: ReactTestRenderer) {
  const [scroll] = renderer.root.findAllByType('Animated.ScrollView', { deep: false });
  return (scroll as { props: { onLayout?: (event: unknown) => void } } | undefined)?.props.onLayout;
}

beforeEach(() => {
  // The reveal fires through a 400ms settle timer; fake timers drive it.
  vi.useFakeTimers();
});

afterEach(() => {
  layout.bottom = 16;
  layout.fontScale = DEFAULT_FONT_SCALE;
  layout.platform = 'android';
  windowState.height = 320;
  keyboardMotion.height.value = 0;
  keyboardMotion.progress.value = 0;
  keyboardMotion.settledHeight = 0;
  keyboardMotion.transitionListeners.clear();
  reanimated.styleFactories.length = 0;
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
    const scroll = findByType('Animated.ScrollView')[0];

    expect(scroll?.props.style).toEqual([undefined, { marginBottom: 84 }]);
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
    const [scroll] = renderer.root.findAllByType('Animated.ScrollView', { deep: false });
    expect(scroll?.props.style).toEqual([undefined, { marginBottom: 34 }]);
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
    settleKeyboard(300);
    const { renderer, unmount } = await renderWithProviders(
      createElement(TabScreenScrollView, null, createElement('Content'))
    );
    layoutFrame(renderer, 402, 0);
    expect(reservedMargin(renderer)).toBe(212);
    // A 300pt frame is the wrapper the released band exposed; the band settles
    // at the floor instead of shrinking further.
    layoutFrame(renderer, 402, 88);
    expect(liveMargin()).toBe(212);
    unmount();
  });
  it('releases a stale portrait measurement on the rotation render', async () => {
    // The rotation render lands before the landscape layout pass reports the
    // new frame, so the portrait room and keyboard band must not collapse it.
    layout.platform = 'ios';
    layout.bottom = 0;
    layout.fontScale = 1;
    windowState.height = 874;
    const ui = () => createElement(TabScreenScrollView, null, createElement('Content'));
    const { renderer, queryClient, unmount } = await renderWithProviders(ui());
    layoutFrame(renderer, 402, 758);
    act(() => {
      settleKeyboard(336);
    });
    expect(liveMargin()).toBe(336);

    windowState.height = 402;
    act(() => {
      renderer.update(createElement(QueryClientProvider, { client: queryClient }, ui()));
    });
    expect(reservedMargin(renderer)).toBe(0);

    layoutFrame(renderer, 402, 298);
    expect(reservedMargin(renderer)).toBe(298 - MIN_BODY_VIEWPORT);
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
    // The IME band is reserved up to the floor: 200 - 88, not the tab-bar band.
    act(() => {
      settleKeyboard(300);
    });
    expect(liveMargin()).toBe(112);
    layoutFrame(renderer, 402, 88);
    expect(liveMargin()).toBe(112);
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
    const [scroll] = renderer.root.findAllByType('Animated.ScrollView', { deep: false });

    const band = getEffectiveTabBarHeight({
      bottomInset: 16,
      platform: 'android',
      fontScale: 1.5,
    });
    expect(scroll?.props.style).toEqual([{ backgroundColor: '#000' }, { marginBottom: band }]);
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
    settleKeyboard(300);
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        SheetScrollView,
        { automaticallyAdjustKeyboardInsets: true },
        createElement('Content')
      )
    );
    const [scroll] = renderer.root.findAllByType('Animated.ScrollView', { deep: false });

    expect(scroll?.props.style).toEqual([undefined, { marginBottom: 300 }]);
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
    settleKeyboard(300);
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
    settleKeyboard(300);
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        SheetScrollView,
        { automaticallyAdjustKeyboardInsets: true },
        createElement('Content')
      )
    );
    const [scroll] = renderer.root.findAllByType('Animated.ScrollView', { deep: false });

    expect(scroll?.props.style).toEqual([undefined, { marginBottom: 0 }]);
    expect(scroll?.props.automaticallyAdjustKeyboardInsets).toBe(true);
    unmount();
  });
});

describe('TabScreenScrollView keyboard occlusion', () => {
  it('replaces the tab-bar band with the IME occlusion so the two never stack', async () => {
    layout.platform = 'android';
    layout.bottom = 16;
    layout.fontScale = 1.5;
    settleKeyboard(300);
    const { renderer, unmount } = await renderWithProviders(
      createElement(TabScreenScrollView, null, createElement('Content'))
    );
    const [scroll] = renderer.root.findAllByType('Animated.ScrollView', { deep: false });
    expect(scroll?.props.style).toEqual([undefined, { marginBottom: 300 }]);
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
    settleKeyboard(300);
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        TabScreenScrollView,
        { automaticallyAdjustKeyboardInsets: true },
        createElement('Content')
      )
    );
    const [scroll] = renderer.root.findAllByType('Animated.ScrollView', { deep: false });
    expect(scroll?.props.style).toEqual([undefined, { marginBottom: 300 }]);
    expect(scroll?.props.automaticallyAdjustKeyboardInsets).toBe(false);
    unmount();
  });

  it('reports the reserved occlusion and defaults keyboardShouldPersistTaps', async () => {
    layout.platform = 'android';
    settleKeyboard(250);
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
    const [scroll] = renderer.root.findAllByType('Animated.ScrollView', { deep: false });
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
    const [scroll] = renderer.root.findAllByType('Animated.ScrollView', { deep: false });
    expect(scroll?.props.keyboardShouldPersistTaps).toBe('never');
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
    settleKeyboard(300);
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        TabScreenScrollView,
        { automaticallyAdjustKeyboardInsets: true },
        createElement('Content')
      )
    );
    const [scroll] = renderer.root.findAllByType('Animated.ScrollView', { deep: false });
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
    const [plainScroll] = plain.renderer.root.findAllByType('Animated.ScrollView', { deep: false });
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

  it('clamps negative keyboard heights to zero and keeps the tab-bar band', async () => {
    layout.platform = 'android';
    layout.bottom = 16;
    layout.fontScale = 1;
    const band = getEffectiveTabBarHeight({
      bottomInset: layout.bottom,
      platform: 'android',
      fontScale: layout.fontScale,
    });
    animateKeyboard(-120, 0);
    const { renderer, unmount } = await renderWithProviders(
      createElement(TabScreenScrollView, null, createElement('Content'))
    );
    const [scroll] = renderer.root.findAllByType('Animated.ScrollView', { deep: false });
    expect(scroll?.props.style).toEqual([undefined, { marginBottom: band }]);
    expect(liveMargin()).toBe(band);
    unmount();
  });
});

describe('TabScreenScrollView keyboard motion', () => {
  it('moves the frame on the UI thread with zero JS re-renders', async () => {
    layout.platform = 'ios';
    layout.bottom = 0;
    layout.fontScale = 1;
    const reports: number[] = [];
    let renders = 0;
    function Host() {
      renders += 1;
      return createElement(
        TabScreenScrollView,
        {
          onKeyboardOcclusionChange: (occlusion: number) => {
            reports.push(occlusion);
          },
        },
        createElement('Content')
      );
    }
    const { unmount } = await renderWithProviders(createElement(Host));
    const baseRenders = renders;
    const baseFactories = reanimated.styleFactories.length;
    const FRAMES = 60;
    for (let step = 1; step <= FRAMES; step += 1) {
      const height = Math.round((300 * step) / FRAMES);
      animateKeyboard(height, step / FRAMES);
      expect(liveMargin()).toBe(height);
    }
    // Every animation frame moved the animated style without a React render or
    // a JS transition report.
    expect(renders).toBe(baseRenders);
    expect(reanimated.styleFactories.length).toBe(baseFactories);
    expect(reports).toEqual([]);
    act(() => {
      settleKeyboard(300);
    });
    expect(renders).toBe(baseRenders);
    expect(reanimated.styleFactories.length).toBe(baseFactories);
    expect(reports).toEqual([300]);
    unmount();
  });

  it('skips layout measurements while a keyboard transition is in flight', async () => {
    layout.platform = 'ios';
    layout.bottom = 0;
    layout.fontScale = 1;
    const { renderer, unmount } = await renderWithProviders(
      createElement(TabScreenScrollView, null, createElement('Content'))
    );
    layoutFrame(renderer, 402, 0);
    layoutFrame(renderer, 402, 100);
    expect(reservedMargin(renderer)).toBe(12);
    const settledFactories = reanimated.styleFactories.length;
    // A layout event under a half-open keyboard would otherwise re-measure the
    // transient geometry against the live height and skew the room.
    animateKeyboard(500, 0.5);
    layoutFrame(renderer, 402, 0);
    expect(reanimated.styleFactories.length).toBe(settledFactories);
    expect(liveMargin()).toBe(12);
    // Once the transition settles the live height measures again.
    animateKeyboard(500, 1);
    layoutFrame(renderer, 402, 100);
    expect(liveMargin()).toBe(24);
    expect(reservedMargin(renderer)).toBe(24);
    unmount();
  });

  it('replays a layout measurement dropped mid-transition when the keyboard settles', async () => {
    layout.platform = 'ios';
    layout.bottom = 0;
    layout.fontScale = 1;
    const { renderer, unmount } = await renderWithProviders(
      createElement(TabScreenScrollView, null, createElement('Content'))
    );
    layoutFrame(renderer, 402, 300);
    expect(reservedMargin(renderer)).toBe(50);
    // A mid-transition layout shrinks the frame while the keyboard is still
    // moving. No further layout event arrives once the keyboard settles, so the
    // dropped geometry must be replayed against the settled band.
    animateKeyboard(300, 0.5);
    layoutFrame(renderer, 402, 100);
    expect(reservedMargin(renderer)).toBe(50);
    act(() => {
      settleKeyboard(500);
    });
    expect(liveMargin()).toBe(274);
    expect(reservedMargin(renderer)).toBe(274);
    unmount();
  });

  it('discards a pending pre-rotation layout when the keyboard settles in a new window', async () => {
    layout.platform = 'ios';
    layout.bottom = 0;
    layout.fontScale = 1;
    windowState.height = 874;
    const ui = () => createElement(TabScreenScrollView, null, createElement('Content'));
    const { renderer, queryClient, unmount } = await renderWithProviders(ui());
    layoutFrame(renderer, 402, 758);
    expect(reservedMargin(renderer)).toBe(50);
    // A mid-transition layout is held for replay when the keyboard settles.
    animateKeyboard(336, 0.5);
    layoutFrame(renderer, 402, 700);
    // The window rotates before the transition lands, so the held portrait
    // geometry must not be replayed against the landscape window.
    windowState.height = 402;
    act(() => {
      renderer.update(createElement(QueryClientProvider, { client: queryClient }, ui()));
    });
    expect(reservedMargin(renderer)).toBe(0);
    act(() => {
      settleKeyboard(336);
    });
    expect(liveMargin()).toBe(0);
    // The landscape layout pass still measures the new room normally.
    layoutFrame(renderer, 402, 298);
    expect(liveMargin()).toBe(298 - MIN_BODY_VIEWPORT);
    unmount();
  });

  it('measures an initial layout during a transition using the live height', async () => {
    layout.platform = 'ios';
    layout.bottom = 0;
    layout.fontScale = 1;
    animateKeyboard(300, 0.5);
    const { renderer, unmount } = await renderWithProviders(
      createElement(TabScreenScrollView, null, createElement('Content'))
    );
    layoutFrame(renderer, 402, 0);
    animateKeyboard(300, 1);
    expect(liveMargin()).toBe(300 - MIN_BODY_VIEWPORT);
    unmount();
  });

  it('cancels a pending focused-input reveal when the keyboard settles back down', async () => {
    layout.platform = 'ios';
    layout.bottom = 34;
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
    act(() => {
      settleKeyboard(300);
    });
    expect(reports).toEqual([300]);
    // Settle back to 0 before the reveal timer fires: the pending reveal must
    // not scroll against a keyboard that is no longer there.
    act(() => {
      settleKeyboard(0);
    });
    await act(async () => {
      await Promise.resolve(vi.advanceTimersByTime(400));
    });
    expect(reports).toEqual([300, 0]);
    expect(reveal.fn).not.toHaveBeenCalled();
    unmount();
  });
});
