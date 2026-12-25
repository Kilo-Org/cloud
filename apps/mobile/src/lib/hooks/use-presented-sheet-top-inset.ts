import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { findNodeHandle, type LayoutChangeEvent, Platform, type ViewInstance } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { type SheetHeaderTopInset } from '@/lib/form-sheet';
import {
  isNativeSurfaceGeometryAvailable,
  presentedSurfaceOriginTop,
} from '@/lib/native-surface-geometry';
import {
  presentedSheetTopClearance,
  presentsAboveWindowInset,
} from '@/lib/presented-sheet-top-inset';

/**
 * When the header samples where the platform presented its surface, in ms after
 * the sheet opens a movement.
 *
 * The presentation is a native animation: the sheet slides up into place, and a
 * sample taken during it answers a position the sheet has already left. The
 * burst spans the presentation, and the last sample is the settled one.
 */
const PRESENT_SAMPLE_MS = [0, 120, 280, 500, 750, 1000];

/** Layout values arrive in pixels that can carry fractional rounding. */
const LAYOUT_EPSILON = 0.5;

function sameLayoutValue(a: number, b: number): boolean {
  return Math.abs(a - b) <= LAYOUT_EPSILON;
}

/**
 * Whether a layout height change represents a clearance change this hook
 * committed. Pending commits are kept in order, so one layout event may report
 * a single commit or several coalesced commits; consume only the prefix the
 * event accounts for.
 */
function consumeClearanceDeltas(deltas: number[], heightDelta: number): boolean {
  let expected = 0;
  for (let index = 0; index < deltas.length; index += 1) {
    expected += deltas[index] ?? 0;
    if (sameLayoutValue(heightDelta, expected)) {
      deltas.splice(0, index + 1);
      return true;
    }
  }
  return false;
}

/**
 * `findNodeHandle`, or null where the runtime does not expose it: a suite that
 * mocks `react-native` partially omits it, and vitest throws on the property
 * access rather than answering undefined (the same guard
 * `readInitialWindowMetrics` uses).
 */
function readViewTag(node: ViewInstance | null): number | null {
  if (node === null) {
    return null;
  }
  try {
    return findNodeHandle(node) ?? null;
  } catch {
    return null;
  }
}

/** What a sheet header reads from the platform that presented its surface. */
export type PresentedSheetTopClearance = {
  /** The top clearance the header adds, in points. */
  clearance: number;
  /** Re-reads the presented origin; the header's own `onLayout`. */
  onLayout: (event?: LayoutChangeEvent) => void;
};

/**
 * The clearance a sheet header adds because the platform presented its sheet
 * above the status bar, in points, plus the layout callback that re-reads it.
 *
 * iOS sizes a `formSheet` by its own maximum height rather than by a fixed
 * fraction of the window, so on a phone short enough the maximum *is* the
 * window and the sheet presents at the window top with its header inside the
 * status bar. Nothing inside the sheet can tell: `measureInWindow`,
 * `getBoundingClientRect` and the shadow tree's root metrics are all resolved
 * inside the presented content, so they report the sheet's own origin on a
 * phone where the sheet sits 62 points lower. The read that moves with the
 * presentation is the native one (`presentedSurfaceOriginTop`), which converts
 * the surface's origin into window coordinates.
 *
 * A surface the platform presented at or below the window's top inset keeps the
 * clearance its mode already reserved, so a standard phone's header does not
 * grow a dead band. `clearance` is therefore the input the settled Android read
 * already resolved, and this read only ever adds to it.
 */
export function usePresentedSheetTopClearance(input: {
  topInset: SheetHeaderTopInset | undefined;
  /** The clearance the header's surface mode and settled read resolved, in points. */
  clearance: number;
  /** The header's own view, read for its origin in window coordinates. */
  surfaceRef: RefObject<ViewInstance | null>;
}): PresentedSheetTopClearance {
  const { topInset, clearance, surfaceRef } = input;
  const insetTop = useSafeAreaInsets().top;
  // The origin the last burst settled on, keyed by that burst. Within one burst
  // the sheet only ever slides up, so the smallest value is the settled one; a
  // later burst (the sheet moved again) replaces it outright, because which edge
  // the presentation leaves is a question about where the sheet is now, not
  // about where it has ever been.
  const [settled, setSettled] = useState<{ burst: number; origin: number } | null>(null);
  // The burst in flight: a newer one retires every sample of the older ones, so
  // a sheet that moves again is only measured by the burst that followed it.
  const burstRef = useRef(0);
  // Whether the burst that is current has more samples to run. A layout that
  // arrives while the mount burst is active records its baseline without
  // restarting that burst.
  const burstActiveRef = useRef(false);
  // At most one sample timer is pending at a time: scheduling a new burst or
  // cleaning up cancels the previous one.
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The header layout last observed, used to distinguish a real external resize
  // from the height change its own clearance commit caused.
  const lastLayoutRef = useRef<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);
  // Clearance changes this hook committed since the last observed layout.
  const committedClearanceRef = useRef<number | null>(null);
  const pendingClearanceDeltasRef = useRef<number[]>([]);
  // Whether this surface can use an origin at all. The rule reads the same
  // predicate, so a mode whose answer would be discarded — `never`,
  // `ios-page-sheet`, an Android surface, a window with no top inset — never
  // runs a burst: the sampling costs a native call per sample and could not
  // move the header.
  const readable =
    isNativeSurfaceGeometryAvailable &&
    presentsAboveWindowInset({ topInset, platform: Platform.OS, insetTop });

  const sample = useCallback(
    async (burst: number) => {
      // The tag is resolved per sample, not once at mount: a header's first
      // layout can arrive before its view is registered, and a view that
      // remounts hands over a new one.
      const tag = readViewTag(surfaceRef.current);
      if (tag === null) {
        return;
      }
      let origin: number | null = null;
      try {
        origin = await presentedSurfaceOriginTop(tag);
      } catch {
        // A sheet dismissed mid-burst has no window to convert into; the header
        // keeps the clearance it has rather than taking the app down.
        return;
      }
      // The burst that owed this read guards it, so a sample whose sheet has
      // already moved again publishes nothing.
      if (burstRef.current !== burst || origin === null) {
        return;
      }
      setSettled(current =>
        current?.burst === burst && current.origin <= origin ? current : { burst, origin }
      );
    },
    [surfaceRef]
  );

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const followPresentation = useCallback(() => {
    clearTimer();
    const burst = burstRef.current + 1;
    burstRef.current = burst;
    burstActiveRef.current = true;
    const startedAt = Date.now();
    let step = 0;
    const scheduleNext = () => {
      if (burstRef.current !== burst) {
        return;
      }
      const at = PRESENT_SAMPLE_MS[step];
      if (at === undefined) {
        timerRef.current = null;
        burstActiveRef.current = false;
        return;
      }
      // Anchor each step to the burst start rather than the previous callback:
      // a late timer (a JS-thread stall while the route mounts) must not add
      // its delay to every later sample and push the settled clearance commit
      // past the presentation window.
      const delayMs = Math.max(0, at - (Date.now() - startedAt));
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (burstRef.current !== burst) {
          return;
        }
        void sample(burst);
        step += 1;
        scheduleNext();
      }, delayMs);
    };
    scheduleNext();
  }, [clearTimer, sample]);

  useEffect(() => {
    if (!readable) {
      return undefined;
    }
    setSettled(null);
    followPresentation();
    return () => {
      // Retires the samples still owed to this mount and cancels the one timer
      // that is still pending.
      burstRef.current += 1;
      burstActiveRef.current = false;
      clearTimer();
    };
  }, [clearTimer, readable, followPresentation]);

  const onLayout = useCallback(
    (event?: LayoutChangeEvent) => {
      if (!readable) {
        return;
      }
      const layout = event?.nativeEvent.layout;
      if (layout === undefined) {
        pendingClearanceDeltasRef.current = [];
        followPresentation();
        return;
      }
      const previous = lastLayoutRef.current;
      if (previous === null) {
        // An initial layout can arrive while the mount burst is already
        // sampling; record its geometry as the baseline without restarting it.
        lastLayoutRef.current = {
          x: layout.x,
          y: layout.y,
          width: layout.width,
          height: layout.height,
        };
        pendingClearanceDeltasRef.current = [];
        if (!burstActiveRef.current) {
          followPresentation();
        }
        return;
      }
      const isOwnClearanceCommit =
        sameLayoutValue(layout.x, previous.x) &&
        sameLayoutValue(layout.y, previous.y) &&
        sameLayoutValue(layout.width, previous.width) &&
        consumeClearanceDeltas(pendingClearanceDeltasRef.current, layout.height - previous.height);
      lastLayoutRef.current = {
        x: layout.x,
        y: layout.y,
        width: layout.width,
        height: layout.height,
      };
      if (isOwnClearanceCommit) {
        return;
      }
      pendingClearanceDeltasRef.current = [];
      followPresentation();
    },
    [readable, followPresentation]
  );

  const resolvedClearance = presentedSheetTopClearance({
    topInset,
    platform: Platform.OS,
    insetTop,
    surfaceOriginTop: settled?.origin ?? null,
    clearance,
  });

  useLayoutEffect(() => {
    if (!readable) {
      lastLayoutRef.current = null;
      committedClearanceRef.current = null;
      pendingClearanceDeltasRef.current = [];
      return;
    }
    const previous = committedClearanceRef.current;
    if (previous === null) {
      committedClearanceRef.current = resolvedClearance;
      return;
    }
    if (previous !== resolvedClearance) {
      pendingClearanceDeltasRef.current.push(resolvedClearance - previous);
      committedClearanceRef.current = resolvedClearance;
    }
  }, [readable, resolvedClearance]);

  return {
    clearance: resolvedClearance,
    onLayout,
  };
}
