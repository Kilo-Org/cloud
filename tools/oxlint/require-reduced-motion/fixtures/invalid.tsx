const enabled = true;
const condition = true;
const reducedMotion = false;

export const a = <Animated.View entering={FadeIn.duration(200)} />; // reported
export const b = <Animated.View exiting={FadeOut.duration(150)} />; // reported
export const c = <Animated.View layout={LinearTransition.duration(150)} />; // reported
export const d = <Animated.Text entering={FadeIn.duration(200)} />; // reported
export const e = <Animated.View entering={enabled ? FadeIn : FadeOut} />; // reported
export const f = <Animated.View layout={condition && LinearTransition} />; // reported
export const g = <Animated.View entering />; // reported
export const h = <Animated.View entering={condition ? undefined : FadeIn} />; // reported
export const i = <Animated.View layout={reducedMotion && LinearTransition} />; // reported
export const j = <Animated.View entering={FadeIn && reducedMotion} />; // reported
export const k = <Animated.View exiting={condition && undefined} />; // reported
