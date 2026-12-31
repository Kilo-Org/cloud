import { useRef } from 'react';
import {
  Platform,
  type ScrollViewInstance,
  type ScrollViewProps,
  useWindowDimensions,
  View,
} from 'react-native';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';

import { useKeyboardMotionHeight } from '@/components/keyboard-motion-provider';
import { RefreshProgress } from '@/components/ui/refresh-progress';
import { useDetailScreenBottomPadding, useSideInsetMarginStyle } from '@/lib/screen-insets';
import { useFocusedInputKeyboardReveal } from '@/lib/use-focused-input-keyboard-reveal';

type DetailScreenScrollViewProps = ScrollViewProps & {
  /**
   * Draw the reduced-motion progress band over the content instead of
   * reserving its `h-9` row above it.
   *
   * In flow, the band is the content's first child, so the caller's container
   * gap is added after it and its 31.5 dp reserve pushes the first child down
   * whenever reduced motion is on: a screen whose first block must sit one
   * section gap below its header would show a band three times that gap under
   * reduced motion. Out of flow it takes neither the gap nor the height, and
   * the static spinner — still the only pull feedback under reduced motion —
   * paints over the top of the first child while a refresh is in flight.
   *
   * Opt-in: every other caller keeps the reserved band.
   */
  overlayRefreshProgress?: boolean;
};

// Detail-screen counterpart to TabScreenScrollView. Provides bottom clearance via
// a trailing spacer instead of contentContainerStyle — setting that style prop
// makes NativeWind drop the caller's contentContainerClassName (padding/gap).
export function DetailScreenScrollView({
  children,
  style,
  overlayRefreshProgress = false,
  automaticallyAdjustKeyboardInsets,
  onLayout,
  onScroll,
  ...props
}: DetailScreenScrollViewProps) {
  const paddingBottom = useDetailScreenBottomPadding();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  // Native-inset callers rely on the scroll view's own focused-field reveal,
  // which runs on focus only. Two re-layouts leave the focused row parked
  // behind the IME: a rotation while the field stays focused, and the IME
  // opening (the keyboard animation re-insets the content but no layout event
  // fires). Re-run the reveal once the transition has landed; see tab-screen.tsx
  // for the full reasoning.
  const reservesImeNatively = Platform.OS === 'ios' && automaticallyAdjustKeyboardInsets === true;
  const keyboardHeight = useKeyboardMotionHeight();
  const { height: windowHeight } = useWindowDimensions();
  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const keyboardInsetStyle = useAnimatedStyle(() => ({
    marginBottom: Math.max(keyboardHeight.value, 0),
  }));
  const { handleFrameLayout, handleScroll } = useFocusedInputKeyboardReveal({
    scrollRef,
    keyboardHeight,
    windowHeight,
    enabled: reservesImeNatively,
    onLayout,
    onScroll,
  });
  // Only the iOS native-inset focused-field reveal reads offsetRef. Leaving
  // onScroll unset on default screens keeps every scroll frame off the JS
  // bridge while caller handlers and the reveal keep their existing path.
  const needsScrollHandler = onScroll != null || reservesImeNatively;
  const refreshBand = props.refreshControl ? (
    <RefreshProgress refreshControl={props.refreshControl} />
  ) : null;
  return (
    <Animated.ScrollView
      {...props}
      ref={scrollRef}
      onLayout={handleFrameLayout}
      onScroll={needsScrollHandler ? handleScroll : undefined}
      // The wrapper reserves the IME in the frame itself; the native inset
      // would shrink the visible content a second time.
      automaticallyAdjustKeyboardInsets={false}
      style={[
        style,
        // No tab-bar band here: the trailing spacer carries the bottom
        // padding while the keyboard is down, and the IME occlusion replaces
        // it while the keyboard is up. Driven on the UI thread so every IME
        // animation frame moves the frame without a React render.
        keyboardInsetStyle,
        sideInsetMarginStyle,
      ]}
    >
      {refreshBand !== null && overlayRefreshProgress ? (
        <View className="absolute inset-x-0 top-0" pointerEvents="none">
          {refreshBand}
        </View>
      ) : (
        refreshBand
      )}
      {children}
      <View style={{ height: paddingBottom }} pointerEvents="none" />
    </Animated.ScrollView>
  );
}
