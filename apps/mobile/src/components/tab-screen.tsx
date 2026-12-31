import { type Ref, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import {
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  type ScrollViewInstance,
  type ScrollViewProps,
  useWindowDimensions,
  View,
} from 'react-native';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';

import {
  useKeyboardMotionHeight,
  useKeyboardMotionProgress,
  useKeyboardMotionTransition,
} from '@/components/keyboard-motion-provider';
import { scrollFocusedInputAboveKeyboard } from '@/lib/keyboard-reveal';
import { clampReservedBand, type FrameMeasurement } from '@/lib/body-viewport';
import { useEffectiveTabBarHeight } from '@/lib/tab-bar-clearance';
import { useSideInsetMarginStyle } from '@/lib/screen-insets';

type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

/** The breathing room a tab screen keeps below its last row, above the band. */
export const TAB_SCREEN_TRAILING_GAP = 16;

/**
 * The bottom chrome this screen clears: the tab bar's rendered height under the
 * tabs navigator, or the safe-area inset alone on a root-stack screen, where no
 * bar is drawn. `useEffectiveTabBarHeight` supplies the tabs layout's label
 * decision, the inset and the platform, so the clearance cannot drift from what
 * is on screen. Shared by the scroll viewport and by `useTabBarBottomPadding`.
 */
function useTabBarHeight() {
  return useEffectiveTabBarHeight();
}

// FlatList/FlashList screens use this directly for contentContainerStyle.paddingBottom.
export function useTabBarBottomPadding() {
  return useTabBarHeight() + TAB_SCREEN_TRAILING_GAP;
}

/**
 * The frame a tab screen's scrollable body occupies: the tab bar's band, or the
 * IME occlusion while the keyboard is up (the bar hides with the keyboard, so
 * the band is replaced, never stacked), plus the side insets a notch or a
 * landscape corner needs.
 *
 * The band is a margin on a `flex-1` frame, so it must be clamped against the
 * room a short window actually has: see `clampReservedBand` in
 * `@/lib/body-viewport`, which enforces the viewport floor from the frame's own
 * layout and releases a measurement taken in another window on rotation. The
 * measured room, not the band it was measured under, is what is kept: the band
 * itself changes with the keyboard, and a limit derived from the tab-bar band
 * would otherwise outlive it and truncate the IME reservation.
 *
 * The margin follows the keyboard on the UI thread through Reanimated, so every
 * IME animation frame moves the frame without a React render or a layout pass.
 *
 * `TabScreenScrollView` and the list bodies that cannot nest a virtualized list
 * inside a scroll view read this, so both reserve the same clearance.
 */
export function useTabScreenFrame() {
  const { frameStyle, measureFrame } = useTabScreenFrameState();
  return { frameStyle, measureFrame };
}

function useTabScreenFrameState() {
  const tabBarHeight = useTabBarHeight();
  return useClampedFrameMargin(tabBarHeight, true);
}

function useClampedFrameMargin(tabBarHeight: number, reserveKeyboard: boolean) {
  const { height: windowHeight } = useWindowDimensions();
  const keyboardHeight = useKeyboardMotionHeight();
  const keyboardProgress = useKeyboardMotionProgress();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const [measured, setMeasured] = useState<FrameMeasurement | null>(null);
  const frameStyle = useAnimatedStyle(() => {
    const keyboardBand = Math.max(keyboardHeight.value, 0);
    let reservedBand = 0;
    if (reserveKeyboard) {
      reservedBand = keyboardBand > 0 ? keyboardBand : tabBarHeight;
    }
    return {
      marginBottom: clampReservedBand(reservedBand, measured, windowHeight),
      ...sideInsetMarginStyle,
    };
  });
  // A collapsed frame reports 0, so the first pass over-estimates the room and
  // can only release band; the pass after it measures the real room and settles
  // on the floor. A pending measurement keeps the window it was taken in so a
  // rotation during the transition discards stale geometry instead of replaying
  // it against the new window height.
  const pendingLayoutRef = useRef<{ height: number; windowHeight: number } | null>(null);
  const measureHeight = useCallback(
    (layoutHeight: number, keyboardBandHeight: number) => {
      const keyboardBand = Math.max(keyboardBandHeight, 0);
      let reservedBand = 0;
      if (reserveKeyboard) {
        reservedBand = keyboardBand > 0 ? keyboardBand : tabBarHeight;
      }
      const frameMargin = clampReservedBand(reservedBand, measured, windowHeight);
      const room = layoutHeight + frameMargin;
      setMeasured(previous =>
        previous?.height === room && previous.windowHeight === windowHeight
          ? previous
          : { height: room, windowHeight }
      );
    },
    [measured, reserveKeyboard, tabBarHeight, windowHeight]
  );
  const measureFrame = useCallback(
    (event: LayoutChangeEvent) => {
      // A layout event that lands mid-transition reports the geometry of the
      // transient band while the live keyboard height keeps moving. Measuring
      // it would skew the room against the settled height and trigger spurious
      // re-renders or jitter; keep the latest geometry and replay it once the
      // transition settles instead of relying on another layout event arriving
      // (a clamped band can leave the frame unchanged at settle).
      if (
        measured !== null &&
        reserveKeyboard &&
        keyboardProgress.value > 0 &&
        keyboardProgress.value < 1
      ) {
        pendingLayoutRef.current = {
          height: event.nativeEvent.layout.height,
          windowHeight,
        };
        return;
      }
      pendingLayoutRef.current = null;
      measureHeight(event.nativeEvent.layout.height, keyboardHeight.value);
    },
    [measured, keyboardHeight, keyboardProgress, measureHeight, reserveKeyboard, windowHeight]
  );
  const handleKeyboardSettled = useCallback(
    (settledHeight: number) => {
      const pendingLayout = pendingLayoutRef.current;
      if (pendingLayout === null) {
        return;
      }
      pendingLayoutRef.current = null;
      if (pendingLayout.windowHeight !== windowHeight) {
        return;
      }
      measureHeight(pendingLayout.height, settledHeight);
    },
    [measureHeight, windowHeight]
  );
  useKeyboardMotionTransition(handleKeyboardSettled, reserveKeyboard);
  return { frameStyle, measureFrame, keyboardHeight };
}

/**
 * A route formSheet opened from the Profile tab can extend under the absolute
 * tab bar on Android. Its last controls need a viewport ending at the bar's
 * top edge, with the 16pt trailing spacer providing breathing room without
 * stealing viewport space.
 *
 * On Android the bar hides with the keyboard, so the frame reserves the IME
 * occlusion instead of the bar height. That band is clamped to the sheet
 * frame's own measured room: a short sheet — a half detent with the keyboard
 * up — keeps a scrollable viewport of `MIN_BODY_VIEWPORT` instead of letting the
 * band collapse it to nothing. On iOS the native formSheet covers the
 * underlying tab bar; it owns its safe-area and keyboard insets, so no extra
 * frame margin is reserved.
 */
export function SheetScrollView({ children, style, onLayout, ...props }: ScrollViewProps) {
  const tabBarHeight = useTabBarHeight();
  const { frameStyle, measureFrame } = useClampedFrameMargin(
    tabBarHeight,
    Platform.OS === 'android'
  );
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      measureFrame(event);
      onLayout?.(event);
    },
    [measureFrame, onLayout]
  );
  return (
    <Animated.ScrollView {...props} onLayout={handleLayout} style={[style, frameStyle]}>
      {children}
      <View style={{ height: TAB_SCREEN_TRAILING_GAP }} pointerEvents="none" />
    </Animated.ScrollView>
  );
}

export function TabScreenScrollView({
  children,
  style,
  refreshControl,
  keyboardShouldPersistTaps = 'handled',
  onKeyboardOcclusionChange,
  onLayout,
  onScroll,
  // automaticallyAdjustKeyboardInsets is deliberately dropped: the wrapper
  // reserves the IME in the frame instead (see the frameMargin comment).
  ref,
  ...props
}: ScrollViewProps & {
  ref?: Ref<ScrollViewInstance>;
  /**
   * Reports the IME occlusion this scroll view reserves, `0` while the keyboard
   * is down. A caller that must reveal its own pinned bottom action once the
   * occlusion lands reads it from here instead of adding a second keyboard
   * listener. Kept in a ref so an inline callback does not resubscribe the
   * effect on every render.
   */
  onKeyboardOcclusionChange?: (occlusion: number) => void;
}) {
  const { frameStyle, measureFrame, keyboardHeight } = useTabScreenFrameState();
  // The wrapper's own scroll-view ref, so the reveal below can drive the
  // responder even when the caller passes none.
  const internalRef = useRef<ScrollViewInstance | null>(null);
  useImperativeHandle<ScrollViewInstance | null, ScrollViewInstance | null>(
    ref,
    () => internalRef.current,
    []
  );
  const onKeyboardOcclusionChangeRef = useRef(onKeyboardOcclusionChange);
  useEffect(() => {
    onKeyboardOcclusionChangeRef.current = onKeyboardOcclusionChange;
  }, [onKeyboardOcclusionChange]);

  // Reserve the tab bar's space in the layout: the bar is an absolute blur
  // overlay, and rows parked behind it read as clipped (b911 vr1 spot check,
  // e2-post-revoke-profile.png / e4-profile-again.png — the Profile Sign-out
  // row under the bar). The viewport ends at the bar's top edge, so a row is
  // never parked under it.
  //
  // The 16pt final gap is breathing room for the last row, so it rides on a
  // trailing spacer inside the scroll content. On the viewport it also clipped
  // content 16pt ABOVE the bar: dark landscape Home showed the EXPLORE section
  // header cut mid-text with an empty band below it, above the bar (home
  // landscape spot defect e1). The spacer keeps the last row clear of the bar
  // when the content is scrolled to the end without stealing a row of the
  // viewport.
  //
  // A trailing spacer, not contentContainerStyle — setting that style prop
  // makes NativeWind drop the caller's contentContainerClassName (gap/
  // padding), collapsing section spacing. The same pattern as
  // DetailScreenScrollView.
  //
  // While the keyboard is up the tab bar is already hidden
  // (`tabBarHideOnKeyboard`), so the tab-bar band is replaced, not stacked: the
  // viewport ends at the IME's top edge so a form's Submit action can scroll
  // clear of the keyboard and stay tappable (Android's edge-to-edge window does
  // not resize for the IME, so a keyboard-blind frame parked the last row — the
  // Delete-account confirmation submit — behind the keyboard with no way to
  // scroll it clear). `keyboardShouldPersistTaps` defaults to `handled` so that
  // submit button receives the tap while the keyboard is open instead of the
  // first tap only dismissing it.
  //
  // The IME is always reserved in the frame (never left to the native inset):
  // the native inset does not clamp programmatic scrolls to the keyboard top,
  // leaving focused content under the IME with no scroll range to drag it
  // clear.
  // `useTabScreenFrame` owns the band and its short-window clamp.
  // The scroll view's own focused-field reveal runs on focus only. Two
  // re-layouts leave the focused row (and whatever sits under it) parked behind
  // the IME, and content that ends near the field may not leave enough slack to
  // drag it clear by hand. Re-run the reveal once the keyboard transition has
  // landed:
  // - on a frame size change (a rotation while the field stays focused), and
  // - when the IME opens (the keyboard animation re-insets the content but no
  //   layout event fires).
  const lastFrameRef = useRef<{ width: number; height: number } | null>(null);
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The scroll offset the scroll view reports through its own onScroll, so the
  // reveal scrolls relative to the current position.
  const offsetRef = useRef(0);
  const occlusionRef = useRef(0);
  const { height: windowHeight } = useWindowDimensions();
  const scheduleReveal = useCallback(() => {
    clearTimeout(revealTimerRef.current);
    revealTimerRef.current = setTimeout(() => {
      revealTimerRef.current = undefined;
      occlusionRef.current = Math.max(keyboardHeight.value, 0);
      scrollFocusedInputAboveKeyboard({
        current: internalRef.current,
        offsetRef,
        occlusionRef,
        windowHeight,
      });
    }, 400);
  }, [keyboardHeight, windowHeight]);
  // The settled transition, not an animation frame, reports the occlusion and
  // re-arms the focused-input reveal. A transition back to 0 cancels any timer
  // still waiting to reveal against a keyboard that is already gone.
  const handleKeyboardTransition = useCallback(
    (settledHeight: number) => {
      const occlusion = Math.max(settledHeight, 0);
      occlusionRef.current = occlusion;
      onKeyboardOcclusionChangeRef.current?.(occlusion);
      if (occlusion > 0) {
        scheduleReveal();
      } else {
        clearTimeout(revealTimerRef.current);
        revealTimerRef.current = undefined;
      }
    },
    [scheduleReveal]
  );
  useKeyboardMotionTransition(handleKeyboardTransition);
  useEffect(
    () => () => {
      clearTimeout(revealTimerRef.current);
      revealTimerRef.current = undefined;
    },
    []
  );
  const handleFrameLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      const last = lastFrameRef.current;
      lastFrameRef.current = { width, height };
      measureFrame(event);
      if (
        keyboardHeight.value > 0 &&
        last != null &&
        (last.width !== width || last.height !== height)
      ) {
        // The layout event fires before the scroll view has re-laid out its
        // content at the new frame, so revealing synchronously scrolls against
        // stale geometry. The reveal timer defers past it.
        scheduleReveal();
      }
      onLayout?.(event);
    },
    [keyboardHeight, measureFrame, onLayout, scheduleReveal]
  );
  const handleScroll = useCallback(
    (event: ScrollEvent) => {
      offsetRef.current = event.nativeEvent.contentOffset.y;
      onScroll?.(event);
    },
    [onScroll]
  );
  return (
    <Animated.ScrollView
      {...props}
      ref={internalRef}
      onLayout={handleFrameLayout}
      onScroll={handleScroll}
      // The wrapper reserves the IME in the frame itself; the native inset
      // would shrink the visible content a second time.
      automaticallyAdjustKeyboardInsets={false}
      refreshControl={refreshControl}
      keyboardShouldPersistTaps={keyboardShouldPersistTaps}
      style={[style, frameStyle]}
    >
      {children}
      <View style={{ height: TAB_SCREEN_TRAILING_GAP }} pointerEvents="none" />
    </Animated.ScrollView>
  );
}
