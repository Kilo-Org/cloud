import { useEffect } from 'react';
import { LinearGradient } from 'expo-linear-gradient';
import { type LayoutChangeEvent, useColorScheme, View } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useSharedValue } from 'react-native-reanimated';

import { createAnimationClock } from '@/lib/animation-clock';
import { cn } from '@/lib/utils';
import { useMotionPolicy } from '@/lib/a11y/motion';

type SkeletonProps = {
  className?: string;
};

/** Soft horizontal highlight over `bg-skeleton-fill` — concrete rgba, not className. */
const LIGHT_SHIMMER = [
  'rgba(255, 255, 255, 0)',
  'rgba(255, 255, 255, 0.45)',
  'rgba(255, 255, 255, 0)',
] as const;
const DARK_SHIMMER = [
  'rgba(255, 255, 255, 0)',
  'rgba(255, 255, 255, 0.1)',
  'rgba(255, 255, 255, 0)',
] as const;

const SHIMMER_DURATION_MS = 1800;
/** Half-cycle for opacity breathe (0.4→1.0). Old value was 1000 ms; full cycle is 1700 ms. */
const PULSE_HALF_CYCLE_MS = 850;

/** LinearGradient is not NativeWind-mapped; fill the absolute overlay. */
const GRADIENT_FILL = { flex: 1 } as const;

const shimmerClock = createAnimationClock({
  duration: SHIMMER_DURATION_MS,
  easing: Easing.inOut(Easing.ease),
  initialValue: 0,
  reverse: false,
  toValue: 1,
});

const pulseClock = createAnimationClock({
  duration: PULSE_HALF_CYCLE_MS,
  initialValue: 0.4,
  reverse: true,
  toValue: 1,
});

function AnimatedSkeleton({ className }: Readonly<SkeletonProps>) {
  const colorScheme = useColorScheme();
  const layoutWidth = useSharedValue(0);

  useEffect(() => {
    shimmerClock.retain();
    pulseClock.retain();
    return () => {
      pulseClock.release();
      shimmerClock.release();
    };
  }, []);

  const shimmerStyle = useAnimatedStyle(() => {
    const width = layoutWidth.value;
    // Before first onLayout, keep the gradient invisible / off-canvas.
    if (width <= 0) {
      return {
        opacity: 0,
        transform: [{ translateX: 0 }],
      };
    }
    // progress 0→1 maps translateX from -width (fully left) to +width (fully right).
    const translateX = -width + shimmerClock.progress.value * width * 2;
    return {
      opacity: 1,
      transform: [{ translateX }],
    };
  });

  const pulseStyle = useAnimatedStyle(() => ({ opacity: pulseClock.progress.value }));

  const onLayout = (event: LayoutChangeEvent) => {
    layoutWidth.value = event.nativeEvent.layout.width;
  };

  const shimmerColors = colorScheme === 'dark' ? DARK_SHIMMER : LIGHT_SHIMMER;

  return (
    <Animated.View
      className={cn('overflow-hidden rounded-md bg-skeleton-fill', className)}
      onLayout={onLayout}
      style={pulseStyle}
    >
      <Animated.View className="absolute inset-0 w-full" pointerEvents="none" style={shimmerStyle}>
        <LinearGradient
          colors={shimmerColors}
          end={{ x: 1, y: 0.5 }}
          start={{ x: 0, y: 0.5 }}
          style={GRADIENT_FILL}
        />
      </Animated.View>
    </Animated.View>
  );
}

export function Skeleton({ className }: Readonly<SkeletonProps>) {
  const { reducedMotion } = useMotionPolicy();

  // Reduced motion: static placeholder block at opacity 0.7 — no gradient, no clock.
  if (reducedMotion) {
    return <View className={cn('rounded-md bg-skeleton-fill opacity-70', className)} />;
  }

  return <AnimatedSkeleton className={className} />;
}
