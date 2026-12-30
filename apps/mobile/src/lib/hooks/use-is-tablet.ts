import { useSyncExternalStore } from 'react';
import { Dimensions, Platform } from 'react-native';

import { isTabletFromDimensions } from '@/lib/hooks/is-tablet';

// `Platform.isPad` is a runtime constant on iOS hardware (not in the public
// TS types for cross-platform code), so we narrow at the call site.
function readIsPad(): boolean {
  if (Platform.OS !== 'ios') {
    return false;
  }
  return (Platform as { isPad?: boolean }).isPad === true;
}

type DimensionsSubscription = { remove: () => void };
type WindowDimensions = { width: number; height: number };

let cachedIsTablet: boolean | null = null;
let dimensionsSubscription: DimensionsSubscription | null = null;
const listeners = new Set<() => void>();

function computeIsTablet(window: WindowDimensions): boolean {
  return isTabletFromDimensions(window.width, window.height, readIsPad());
}

function getSnapshot(): boolean {
  cachedIsTablet ??= computeIsTablet(Dimensions.get('window'));
  return cachedIsTablet;
}

function handleDimensionsChange(dimensions: { window: WindowDimensions }): void {
  const next = computeIsTablet(dimensions.window);
  if (next === cachedIsTablet) {
    return;
  }
  cachedIsTablet = next;
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    // Re-read at subscription time: dimensions may have changed between the
    // render that sampled the snapshot and the commit that subscribes.
    cachedIsTablet = computeIsTablet(Dimensions.get('window'));
    dimensionsSubscription = Dimensions.addEventListener('change', handleDimensionsChange);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      dimensionsSubscription?.remove();
      dimensionsSubscription = null;
      cachedIsTablet = null;
    }
  };
}

/**
 * Live-recomputed tablet/phone split. Use for layouts that branch on form
 * factor (single-pane vs split-view, sheet detents, etc.). The threshold
 * itself is a pure decision in `isTabletFromDimensions` so it stays
 * unit-testable without RN's window/Platform globals.
 *
 * Consumers subscribe to the boolean classification rather than full window
 * metrics, so resizes and rotations within the same form factor do not
 * re-render them.
 */
export function useIsTablet(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot);
}
