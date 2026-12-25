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
export const l = <Animated.View entering={reducedMotion ? FadeIn : FadeOut} />; // reported
export const m = <Animated.View entering={reducedMotion ? FadeIn : undefined} />; // reported
export const n = <Animated.View entering={reducedMotion && condition ? undefined : FadeIn} />; // reported
export const o = <Animated.View layout={!!reducedMotion && LinearTransition} />; // reported
export const p = <Animated.View entering={!(reducedMotion && condition) && FadeIn} />; // reported
export const q = <Animated.View entering={selectReducedMotionEntrance(false, FadeIn)} />; // reported
export const r = <Animated.View entering={selectReducedMotionEntrance(condition, FadeIn)} />; // reported
export const s = <Animated.View entering={selectReducedMotionEntrance(!reducedMotion, FadeIn)} />; // reported
