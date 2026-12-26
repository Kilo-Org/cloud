declare const rm: boolean;
declare const skip: boolean;
declare const showToolbar: boolean;

export const accepted = [
  <Animated.View />,
  <Animated.View entering={undefined} />,
  <Animated.View entering={selectReducedMotionEntrance(rm, FadeIn)} />,
  <Animated.View exiting={selectReducedMotionEntrance(rm, FadeOut)} />,
  <Animated.View entering={rm ? undefined : FadeIn} />,
  <Animated.View exiting={rm ? FadeOut : undefined} />,
  <Animated.View layout={rm ? undefined : LinearTransition} />,
  <Animated.View layout={rm || !showToolbar ? undefined : LinearTransition} />,
  <Animated.View entering={skip ? undefined : selectReducedMotionEntrance(rm, FadeIn)} />,
  <Animated.View entering={showToolbar ? selectReducedMotionEntrance(rm, FadeIn) : undefined} />,
  <Animated.View entering={rm ? (skip ? undefined : FadeIn) : FadeIn} />,
  <Animated.View entering={undefined as unknown as undefined} />,
  <Motion.View entering={FadeIn} />,
  <AnimatedText entering={FadeIn} />,
];
