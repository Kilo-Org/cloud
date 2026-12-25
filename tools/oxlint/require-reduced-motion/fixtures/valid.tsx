const reducedMotion = true;
const systemReducedMotion = false;
const condition = true;

export const a = <Animated.View entering={undefined} exiting={null} layout={undefined} />;
export const b = <Animated.View entering={selectReducedMotionEntrance(reducedMotion, FadeIn)} />;
export const c = <Animated.View exiting={reducedMotion ? undefined : FadeOut} />;
export const d = <Animated.View layout={reducedMotion || condition ? undefined : FadeIn} />;
export const e = <Animated.View entering={systemReducedMotion ? undefined : FadeIn} />;
export const f = (
  <Animated.View
    exiting={condition ? selectReducedMotionEntrance(reducedMotion, FadeOut) : undefined}
  />
);
export const g = <Animated.View layout={!reducedMotion && LinearTransition} />;
export const h = (
  <Animated.View
    layout={condition ? undefined : selectReducedMotionEntrance(reducedMotion, LinearTransition)}
  />
);
export const i = <View entering={FadeIn} exiting={FadeOut} layout={LinearTransition} />;
export const j = <Animated.View exiting={!reducedMotion ? FadeOut : undefined} />;
export const k = <Animated.View layout={!!reducedMotion ? undefined : LinearTransition} />;
export const l = (
  <Animated.View layout={reducedMotion || !condition ? undefined : LinearTransition} />
);
