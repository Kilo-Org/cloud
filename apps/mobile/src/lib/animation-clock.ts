import { cancelAnimation, makeMutable, withRepeat, withTiming } from 'react-native-reanimated';

type AnimationClockOptions = {
  initialValue: number;
  toValue: number;
  duration: number;
  easing?: NonNullable<Parameters<typeof withTiming>[1]>['easing'];
  reverse: boolean;
};

/**
 * One module-level Reanimated clock shared by every mounted consumer.
 * Refcounted: 0→1 resets and starts withRepeat; 1→0 cancels and resets.
 */
export function createAnimationClock({
  initialValue,
  toValue,
  duration,
  easing,
  reverse,
}: AnimationClockOptions) {
  const progress = makeMutable(initialValue);
  let refCount = 0;

  function retain(): void {
    refCount += 1;
    if (refCount === 1) {
      progress.value = initialValue;
      const timingConfig = easing === undefined ? { duration } : { duration, easing };
      progress.value = withRepeat(withTiming(toValue, timingConfig), -1, reverse);
    }
  }

  function release(): void {
    if (refCount <= 0) {
      return;
    }
    refCount -= 1;
    if (refCount === 0) {
      cancelAnimation(progress);
      progress.value = initialValue;
    }
  }

  return { progress, retain, release };
}
