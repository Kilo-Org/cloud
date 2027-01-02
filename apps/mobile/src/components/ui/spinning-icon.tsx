import { type LucideIcon } from '@/components/ui/icons';
import { useEffect } from 'react';
import Animated, {
  cancelAnimation,
  Easing,
  makeMutable,
  useAnimatedStyle,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';

import { useMotionPolicy } from '@/lib/a11y/motion';

type SpinningIconProps = {
  icon: LucideIcon;
  size: number;
  color: string;
  /** Whether the icon should currently be rotating. Defaults to true. */
  spinning?: boolean;
};

/**
 * One module-level rotation clock shared by every animating SpinningIcon.
 * Refcounted: 0→1 starts withRepeat; 1→0 cancels and resets.
 */
const rotationProgress = makeMutable(0);
let rotationRefCount = 0;

function retainRotationClock(): void {
  rotationRefCount += 1;
  if (rotationRefCount === 1) {
    rotationProgress.value = 0;
    rotationProgress.value = withRepeat(
      withTiming(360, { duration: 1000, easing: Easing.linear }),
      -1,
      false
    );
  }
}

function releaseRotationClock(): void {
  if (rotationRefCount <= 0) {
    return;
  }
  rotationRefCount -= 1;
  if (rotationRefCount === 0) {
    cancelAnimation(rotationProgress);
    rotationProgress.value = 0;
  }
}

type AnimatedSpinningIconProps = {
  icon: LucideIcon;
  size: number;
  color: string;
};

function AnimatedSpinningIcon({ icon: Icon, size, color }: Readonly<AnimatedSpinningIconProps>) {
  useEffect(() => {
    retainRotationClock();
    return releaseRotationClock;
  }, []);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotationProgress.value}deg` }],
  }));

  return (
    <Animated.View style={animatedStyle}>
      <Icon size={size} color={color} />
    </Animated.View>
  );
}

/** Lucide icon with an infinite-rotate loop, honoring the shared motion policy. */
export function SpinningIcon({
  icon: Icon,
  size,
  color,
  spinning = true,
}: Readonly<SpinningIconProps>) {
  const { reducedMotion } = useMotionPolicy();

  if (!spinning || reducedMotion) {
    return <Icon size={size} color={color} />;
  }

  return <AnimatedSpinningIcon icon={Icon} size={size} color={color} />;
}
