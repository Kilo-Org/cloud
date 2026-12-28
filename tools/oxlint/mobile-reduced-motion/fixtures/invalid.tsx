declare const rm: boolean;
declare const open: boolean;
declare const animation: unknown;

export const flagged = [
  <Animated.View entering={FadeIn} />, // reported
  <Animated.View exiting={FadeOut.duration(150)} />, // reported
  <Animated.View layout={LinearTransition} />, // reported
  <Animated.View entering={rm ? FadeIn : FadeOut} />, // reported
  <Animated.View layout={rm ? LinearTransition : FadeOut} />, // reported
  <Animated.View entering={animation} />, // reported
  <Animated.View entering={FadeIn as unknown} />, // reported
  <Animated.View entering />, // reported
  <Animated.View layout={false} />, // reported
  <Animated.View entering={open ? undefined : FadeIn} exiting={FadeOut} />, // reported
  <Animated.Text exiting={rm ? FadeIn : FadeOut} />, // reported
  <Animated.View entering={rm ? undefined : FadeIn} layout={LinearTransition} />, // reported
  <Animated.View layout={rm ? (open ? FadeIn : FadeOut) : FadeIn} />, // reported
  <Animated.View entering={!rm} />, // reported
  <Animated.View layout={typeof animation} />, // reported
  <Animated.View entering={!void 0} />, // reported
  <Animated.View exiting={animationFactory(void 0)} />, // reported
];
