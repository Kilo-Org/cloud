import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from 'react';
import {
  KeyboardProvider,
  useGenericKeyboardHandler,
  useKeyboardContext,
} from 'react-native-keyboard-controller';
import { type SharedValue, useSharedValue } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

type KeyboardTransitionListener = (height: number) => void;

type KeyboardMotion = {
  /** 0 while the keyboard is down, 1 when it has landed. */
  progress: SharedValue<number>;
  /** The keyboard's height in dp; 0 while it is down. */
  height: SharedValue<number>;
  /** JS-thread listeners for settled transitions; never called per frame. */
  subscribeTransition: (listener: KeyboardTransitionListener) => () => void;
};

type SharedMotionValue = {
  motion: KeyboardMotion;
  reportTransition: (height: number) => void;
};

const KeyboardMotionContext = createContext<KeyboardMotion | null>(null);

export function KeyboardMotionProvider({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <KeyboardProvider>
      <KeyboardMotionValues>{children}</KeyboardMotionValues>
    </KeyboardProvider>
  );
}

/** The library's shared iOS progress reports destinations; its motion handlers report native frames. */
function KeyboardMotionValues({ children }: Readonly<{ children: ReactNode }>) {
  const { reanimated } = useKeyboardContext();
  const { motion, reportTransition } = useSharedMotionValue();
  const progress = motion.progress;

  useEffect(() => {
    progress.value = reanimated.progress.value;
  }, [progress, reanimated.progress]);

  useGenericKeyboardHandler(
    {
      onMove: event => {
        'worklet';
        progress.value = event.progress;
        motion.height.value = event.height;
      },
      onInteractive: event => {
        'worklet';
        progress.value = event.progress;
        motion.height.value = event.height;
      },
      onEnd: event => {
        'worklet';
        progress.value = event.progress;
        motion.height.value = event.height;
        // A settled transition — open, close, or a height change while the
        // keyboard stays up — notifies JS once, never on animation frames.
        scheduleOnRN(reportTransition, event.height);
      },
    },
    // The value objects are stable for the provider's lifetime.
    [motion, reportTransition]
  );

  return <KeyboardMotionContext value={motion}>{children}</KeyboardMotionContext>;
}

function useSharedMotionValue(): SharedMotionValue {
  const progress = useSharedValue(0);
  const height = useSharedValue(0);
  const settledHeightRef = useRef(0);
  const transitionListenersRef = useRef(new Set<KeyboardTransitionListener>());
  const subscribeTransition = useCallback((listener: KeyboardTransitionListener) => {
    const listeners = transitionListenersRef.current;
    listeners.add(listener);
    // A view mounted while the keyboard is already up still sees the settled
    // height, matching the update an open transition would have delivered.
    if (settledHeightRef.current > 0) {
      listener(settledHeightRef.current);
    }
    return () => {
      listeners.delete(listener);
    };
  }, []);
  const reportTransition = useCallback((nextHeight: number) => {
    const settledHeight = Math.max(nextHeight, 0);
    settledHeightRef.current = settledHeight;
    for (const listener of transitionListenersRef.current) {
      listener(settledHeight);
    }
  }, []);
  const motion = useMemo(
    () => ({ progress, height, subscribeTransition }),
    [progress, height, subscribeTransition]
  );
  return { motion, reportTransition };
}

function useKeyboardMotion(): KeyboardMotion {
  const motion = useContext(KeyboardMotionContext);
  if (motion === null) {
    throw new Error('KeyboardMotionProvider is required for keyboard motion');
  }
  return motion;
}

export function useKeyboardMotionProgress(): SharedValue<number> {
  return useKeyboardMotion().progress;
}

/**
 * The keyboard's height, updated on the UI thread with the keyboard's own
 * frames. A view that follows it moves in the same frame as the keyboard, with
 * no layout pass in between.
 */
export function useKeyboardMotionHeight(): SharedValue<number> {
  return useKeyboardMotion().height;
}

/**
 * Subscribes to settled keyboard transitions on the JS thread: the keyboard
 * opened, closed, or changed height while staying visible. The listener runs
 * once per settled transition with the keyboard's final height in dp (`0`
 * while down), never on animation frames, so a caller can react to the landed
 * keyboard without a per-frame React render. A view that subscribes while the
 * keyboard is already up receives its settled height immediately.
 */
export function useKeyboardMotionTransition(
  listener: KeyboardTransitionListener,
  enabled = true
): void {
  const motion = useKeyboardMotion();
  const listenerRef = useRef(listener);
  useEffect(() => {
    listenerRef.current = listener;
  }, [listener]);
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    return motion.subscribeTransition(height => {
      listenerRef.current(height);
    });
  }, [enabled, motion]);
}
