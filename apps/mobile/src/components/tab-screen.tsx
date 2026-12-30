import { type Ref, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import {
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  type ScrollViewInstance,
  type ScrollViewProps,
  useWindowDimensions,
  View,
  type ViewStyle,
} from 'react-native';
import Animated, {
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';

import {
  useKeyboardMotionHeight,
  useKeyboardMotionTransition,
} from '@/components/keyboard-motion-provider';
import { scrollFocusedInputAboveKeyboard } from '@/lib/keyboard-reveal';
import { MIN_BODY_VIEWPORT } from '@/lib/body-viewport';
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
 * The declared band a scroll frame reserves below its body, clamped to the room
 * that frame measured for itself: a window shorter than the band gives up part
 * of the band instead of collapsing the viewport below `MIN_BODY_VIEWPORT`.
 * Runs as a UI-thread worklet so keyboard frames recompute the margin without
 * a React render.
 */
export function clampFrameMargin(reservedBand: number, availableHeight: number | null): number {
  'worklet';
  if (reservedBand <= 0) {
    return 0;
  }
  if (availableHeight === null) {
    return reservedBand;
  }
  return Math.min(reservedBand, Math.max(0, availableHeight - MIN_BODY_VIEWPORT));
}

/**
 * The frame a tab screen's scrollable body occupies: the tab bar's band, or the
 * IME occlusion while the keyboard is up (the bar hides with the keyboard, so
 * the band is replaced, never stacked), plus the side insets a notch or a
 * landscape corner needs.
 *
 * The band is a margin on a `flex-1` frame, so it must be clamped against the
 * room a short window actually has: see `MIN_BODY_VIEWPORT` in
 * `@/lib/body-viewport`, which `useClampedFrameMargin` enforces from the frame's
 * own layout. The measured room, not the band it was measured under, is what is
 * kept: the band itself changes with the keyboard, and a limit derived from the
 * tab-bar band would otherwise outlive it and truncate the IME reservation.
 *
 * The keyboard height lives in a SharedValue and the margin is computed in a
 * worklet, so keyboard animation frames move the frame on the UI thread without
 * a JS render.
 *
 * `TabScreenScrollView` and the list bodies that cannot nest a virtualized list
 * inside a scroll view read this, so both reserve the same clearance.
 */
export function useTabScreenFrame() {
  const tabBarHeight = useTabBarHeight();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  // The provider's keyboard height reaches the screen bottom on both platforms.
  const keyboardHeight = useKeyboardMotionHeight();
  const { frameStyle, measureFrame } = useClampedFrameMargin(
    tabBarHeight,
    keyboardHeight,
    sideInsetMarginStyle
  );
  return { frameStyle, measureFrame };
}

/**
 * The declared band a scroll frame reserves below its body, clamped to the room
 * that frame measured for itself. `measureFrame` is the frame's `onLayout`
 * handler; a caller that already has one runs both. The measured room lives in
 * a SharedValue, so a layout pass never triggers a React state update.
 *
 * When `keyboardHeight` is null the band never follows the keyboard and the
 * animated style worklet never reads a keyboard height (iOS form sheets own
 * their keyboard insets natively).
 */
function useClampedFrameMargin(
  baseBand: number,
  keyboardHeight: SharedValue<number> | null,
  extraStyle?: ViewStyle
) {
  const availableHeight = useSharedValue<number | null>(null);
  const frameStyle = useAnimatedStyle<ViewStyle>(() => {
    const occlusion = keyboardHeight === null ? 0 : Math.max(keyboardHeight.value, 0);
    const reservedBand = occlusion > 0 ? occlusion : baseBand;
    return {
      ...extraStyle,
      marginBottom: clampFrameMargin(reservedBand, availableHeight.value),
    };
  });
  // A collapsed frame reports 0, so the first pass over-estimates the room and
  // can only release band; the pass after it measures the real room and settles
  // on the floor.
  const measureFrame = useCallback(
    (event: LayoutChangeEvent) => {
      const occlusion = keyboardHeight === null ? 0 : Math.max(keyboardHeight.value, 0);
      const reservedBand = occlusion > 0 ? occlusion : baseBand;
      const currentMargin = clampFrameMargin(reservedBand, availableHeight.value);
      const room = event.nativeEvent.layout.height + currentMargin;
      if (room !== availableHeight.value) {
        availableHeight.value = room;
      }
    },
    [availableHeight, baseBand, keyboardHeight]
  );
  return { frameStyle, measureFrame };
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
  const keyboardHeight = useKeyboardMotionHeight();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  // On iOS the native formSheet owns its keyboard insets: pass no keyboard
  // height so the animated style worklet never reads it.
  const usesKeyboardBand = Platform.OS === 'android';
  const baseBand = usesKeyboardBand ? tabBarHeight : 0;
  const { frameStyle, measureFrame } = useClampedFrameMargin(
    baseBand,
    usesKeyboardBand ? keyboardHeight : null,
    sideInsetMarginStyle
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
   * listener. Reports once per settled keyboard transition, never per frame.
   */
  onKeyboardOcclusionChange?: (occlusion: number) => void;
}) {
  const { frameStyle, measureFrame } = useTabScreenFrame();
  const keyboardHeight = useKeyboardMotionHeight();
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
