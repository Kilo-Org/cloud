import { type LucideIcon } from '@/components/ui/icons';
import { useEffect } from 'react';
import Animated, { Easing, useAnimatedStyle } from 'react-native-reanimated';

import { useMotionPolicy } from '@/lib/a11y/motion';
import { createAnimationClock } from '@/lib/animation-clock';

type SpinningIconProps = {
  icon: LucideIcon;
  size: number;
  color: string;
  /** Whether the icon should currently be rotating. Defaults to true. */
  spinning?: boolean;
};

const rotationClock = createAnimationClock({
  duration: 1000,
  easing: Easing.linear,
  initialValue: 0,
  reverse: false,
  toValue: 360,
});

type AnimatedSpinningIconProps = {
  icon: LucideIcon;
  size: number;
  color: string;
};

function AnimatedSpinningIcon({ icon: Icon, size, color }: Readonly<AnimatedSpinningIconProps>) {
  useEffect(() => {
    rotationClock.retain();
    return rotationClock.release;
  }, []);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotationClock.progress.value}deg` }],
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
