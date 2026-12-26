import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { TimeToFullDisplay } from '@sentry/react-native';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { type ViewStyle } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useFrameCallback,
  useSharedValue,
  withDelay,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import logo from '@/../assets/images/logo-mark.png';
import { Image } from '@/components/ui/image';
import { SPLASH_CONTENT_OVERSCAN, splashContentScale } from '@/components/splash-reveal';
import { SPLASH_BACKGROUND_COLOR, SPLASH_DISC_SIZE, SPLASH_LOGO_SIZE } from '@/lib/splash-branding';
import { isStartupComplete, subscribeStartupComplete } from '@/lib/startup-timing';
import { useMotionPolicy } from '@/lib/a11y/motion';

const HIDE_SAFETY_MS = 2000;
const LOGO_LOAD_SAFETY_MS = 500;
const REVEAL_START_SAFETY_MS = 1000;

/** The mark's box: the size the native splash paints it at, so nothing moves. */
const logoBox = { width: SPLASH_LOGO_SIZE, height: SPLASH_LOGO_SIZE } satisfies ViewStyle;

/** The reveal disc's box: the mark's size plus its ring. */
const discBox = { width: SPLASH_DISC_SIZE, height: SPLASH_DISC_SIZE } satisfies ViewStyle;

/** The field behind the mark: the same colour the native splash paints, taken
 *  from the shared module rather than a class because NativeWind cannot
 *  interpolate a constant into the animated style beside it. */
const splashBackground = { backgroundColor: SPLASH_BACKGROUND_COLOR } satisfies ViewStyle;

// Reveal timeline. The logo dips, punches through the viewer and clears the
// frame, and only then does a disc of the app's own background wipe the yellow
// away and hand over to the live tree. `logo-mark.png` is a transparent letter
// mark, so a dropped frame cannot show a yellow or black tile.
const DIP_MS = 100;
const DIP_SCALE = 0.9;
const PUNCH_DELAY_MS = 100;
const PUNCH_MS = 180;
const PUNCH_SCALE = 1.5;
const DISC_DELAY_MS = 280;
const DISC_MS = 320;
const HANDOVER_DELAY_MS = 480;
const HANDOVER_MS = 170;
/**
 * How far the reveal disc grows. 16x clears the diagonal of every phone
 * and tablet this app runs on, so the disc never leaves a yellow wedge in a
 * corner; a fixed factor keeps the overlay free of any layout dependency. The
 * growth is linear so the wipe's leading edge crosses the screen at a steady
 * speed instead of shooting off in the first few frames.
 */
const DISC_COVER_SCALE = 16;
/**
 * Longest gap that still counts as a rendered frame, at 60Hz plus slack. A
 * longer gap means the render thread is still busy with the handover.
 */
const HEALTHY_FRAME_MS = 34;

export function AnimatedSplashOverlay() {
  const complete = useSyncExternalStore(subscribeStartupComplete, isStartupComplete);
  // Fast-refresh / test guard: if startup already completed before mount, never
  // paint the yellow frame again.
  const [dismissed, setDismissed] = useState(() => isStartupComplete());
  const [logoLoaded, setLogoLoaded] = useState(false);
  const [logoWaived, setLogoWaived] = useState(false);
  const exitStartedRef = useRef(false);
  const mountedRef = useRef(true);
  const hideSafetyRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hideSafetyResolveRef = useRef<(() => void) | undefined>(undefined);
  const revealSafetyRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const frameCallbackRef = useRef<ReturnType<typeof useFrameCallback> | undefined>(undefined);
  const { reducedMotion } = useMotionPolicy();
  const overlayOpacity = useSharedValue(1);
  const discScale = useSharedValue(0);
  const logoScale = useSharedValue(1);
  const logoOpacity = useSharedValue(1);
  const revealStarted = useSharedValue(false);

  const startReveal = useCallback(() => {
    'worklet';
    logoScale.value = withSequence(
      withTiming(DIP_SCALE, { duration: DIP_MS, easing: Easing.out(Easing.quad) }),
      withTiming(PUNCH_SCALE, { duration: PUNCH_MS, easing: Easing.in(Easing.cubic) })
    );
    logoOpacity.value = withDelay(PUNCH_DELAY_MS, withTiming(0, { duration: PUNCH_MS }));
    discScale.value = withDelay(
      DISC_DELAY_MS,
      withTiming(DISC_COVER_SCALE, { duration: DISC_MS, easing: Easing.linear })
    );
    splashContentScale.value = withDelay(
      HANDOVER_DELAY_MS,
      withTiming(1, { duration: HANDOVER_MS, easing: Easing.out(Easing.cubic) })
    );
    overlayOpacity.value = withDelay(
      HANDOVER_DELAY_MS,
      withTiming(0, { duration: HANDOVER_MS }, finished => {
        if (finished) {
          scheduleOnRN(setDismissed, true);
        }
      })
    );
  }, [discScale, logoOpacity, logoScale, overlayOpacity]);

  // Hiding the native splash uncovers the whole app tree, and compositing it
  // costs a few hundred milliseconds on a cold start. Reanimated drives the
  // reveal off the render clock, so starting it in the same tick spends that
  // time on frames nobody sees: the first painted frame lands a third of the
  // way in, and the logo appears to jump to a smaller size. Wait for a frame
  // the device actually rendered. The overlay is pixel-identical to the native
  // splash, so the wait is invisible.
  const frameCallback = useFrameCallback(({ timeSincePreviousFrame }) => {
    'worklet';
    if (revealStarted.value) {
      return;
    }
    if (timeSincePreviousFrame === null || timeSincePreviousFrame > HEALTHY_FRAME_MS) {
      return;
    }
    revealStarted.value = true;
    startReveal();
  }, false);

  useEffect(() => {
    const timer = setTimeout(() => {
      setLogoWaived(true);
    }, LOGO_LOAD_SAFETY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    frameCallbackRef.current = frameCallback;
  }, [frameCallback]);

  useEffect(() => {
    if (!complete || dismissed || !(logoLoaded || logoWaived) || exitStartedRef.current) {
      return;
    }

    async function hideAndExit() {
      let hideSafetyTimer: ReturnType<typeof setTimeout> | undefined = undefined;
      let hideSafetyResolve: (() => void) | undefined = undefined;
      try {
        // Same fire-and-forget contract as the old `void hideAsync()`; the race
        // bounds a wedged native call.
        await Promise.race([
          SplashScreen.hideAsync(),
          new Promise<void>(resolve => {
            hideSafetyResolve = resolve;
            hideSafetyResolveRef.current = resolve;
            hideSafetyTimer = setTimeout(resolve, HIDE_SAFETY_MS);
            hideSafetyRef.current = hideSafetyTimer;
          }),
        ]);
      } catch {
        // Ignore — parity with today's behavior.
      } finally {
        clearTimeout(hideSafetyTimer);
        if (hideSafetyRef.current === hideSafetyTimer) {
          hideSafetyRef.current = undefined;
        }
        if (hideSafetyResolveRef.current === hideSafetyResolve) {
          hideSafetyResolveRef.current = undefined;
        }
      }
      if (!mountedRef.current) {
        return;
      }
      if (reducedMotion) {
        setDismissed(true);
        return;
      }
      // The tree is already mounted behind the disc, so the overscan is set
      // before the wait and only its settle is visible.
      splashContentScale.value = SPLASH_CONTENT_OVERSCAN;
      frameCallback.setActive(true);
      // A device that never reports a healthy frame must not strand the
      // overlay on screen.
      revealSafetyRef.current = setTimeout(() => {
        if (!revealStarted.value) {
          revealStarted.value = true;
          startReveal();
        }
      }, REVEAL_START_SAFETY_MS);
    }

    exitStartedRef.current = true;
    void hideAndExit();
  }, [
    complete,
    dismissed,
    logoLoaded,
    logoWaived,
    reducedMotion,
    frameCallback,
    revealStarted,
    startReveal,
  ]);

  // Teardown is keyed on the overlay being gone, not on the handover effect's
  // deps: the logo-load and logo-waive flags can still flip after the handover,
  // and a cleanup on those would disarm the reveal before it ever starts.
  useEffect(() => {
    if (!dismissed) {
      return;
    }
    clearTimeout(revealSafetyRef.current);
    revealSafetyRef.current = undefined;
    frameCallback.setActive(false);
  }, [dismissed, frameCallback]);

  // Unmounting before dismissal must release the pending timers and frame
  // callback, and stop any in-flight hide-and-exit continuation.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const resolveHideSafety = hideSafetyResolveRef.current;
      hideSafetyResolveRef.current = undefined;
      clearTimeout(hideSafetyRef.current);
      hideSafetyRef.current = undefined;
      // Resolve the race's safety promise too: if `hideAsync()` is wedged, its
      // continuation would otherwise stay suspended and retain component state.
      resolveHideSafety?.();
      clearTimeout(revealSafetyRef.current);
      revealSafetyRef.current = undefined;
      frameCallbackRef.current?.setActive(false);
    };
  }, []);

  const overlayStyle = useAnimatedStyle(() => ({ opacity: overlayOpacity.value }));
  const discStyle = useAnimatedStyle(() => ({ transform: [{ scale: discScale.value }] }));
  const logoStyle = useAnimatedStyle(() => ({
    opacity: logoOpacity.value,
    transform: [{ scale: logoScale.value }],
  }));

  return (
    <>
      {/* TTFD means "the launch's final frame is visible": record after the overlay
          is gone, for every outcome — error screens are the launch's full display too. */}
      <TimeToFullDisplay ready={dismissed} />
      {dismissed ? null : (
        <>
          {/* The overlay paints SPLASH_BACKGROUND_COLOR, so the status bar needs
              dark icons whatever the theme is. Mounted after the root
              `style="auto"` bar, it wins the merge until the reveal ends and
              this unmounts. */}
          <StatusBar style="dark" />
          <Animated.View
            pointerEvents="none"
            className="absolute inset-0 items-center justify-center"
            style={[overlayStyle, splashBackground]}
          >
            <Animated.View
              className="absolute rounded-full bg-background"
              style={[discBox, discStyle]}
            />
            <Animated.View style={logoStyle}>
              <Image
                source={logo}
                style={logoBox}
                transition={0}
                onLoad={() => {
                  setLogoLoaded(true);
                }}
              />
            </Animated.View>
          </Animated.View>
        </>
      )}
    </>
  );
}
