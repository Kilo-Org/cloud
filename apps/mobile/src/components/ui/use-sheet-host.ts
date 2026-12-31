import { useCallback, useEffect, useRef, useState } from 'react';

import { useAppUnlocked } from '@/lib/app-unlock-status-context';
import { SHEET_TOUCH_SETTLE_MS } from '@/lib/sheet-touch-guard';

type SheetHost = {
  /** Whether the host should render its sheet now. */
  readonly mounted: boolean;
  /** Hand this to the sheet's `onDismiss`. */
  readonly onDismiss: () => void;
};

/**
 * Keeps a sheet host mounted while its sheet is open or dismissing, and drops
 * its body after the native dismissal settles.
 *
 * `Sheet` arms a touch-settle hold for `SHEET_TOUCH_SETTLE_MS` just before it
 * reports the finished dismissal, and its unmount cleanup releases that hold.
 * Unmounting the host from `onDismiss` would reopen the tap-through window the
 * hold closes, so the host waits for the window to pass before returning null.
 * Waiting also keeps a closed sheet's body work off the screen's renders.
 *
 * `Sheet` also suppresses presentation while App Lock is locked or loading. A
 * sheet that never presented has no native window, animation, or settle hold to
 * wait for, so closing it unmounts the body immediately instead of waiting for
 * an `onDismiss` that will never come.
 */
export function useSheetHost(visible: boolean): SheetHost {
  const appUnlocked = useAppUnlocked();
  const effectiveVisible = visible && appUnlocked;
  const [dismissed, setDismissed] = useState(!visible);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const presentedRef = useRef(effectiveVisible);
  const previousVisibleRef = useRef(visible);

  const clearTimer = useCallback(() => {
    if (timerRef.current === null) {
      return;
    }
    clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  useEffect(() => {
    const wasVisible = previousVisibleRef.current;
    previousVisibleRef.current = visible;
    if (visible) {
      clearTimer();
      setDismissed(false);
      if (effectiveVisible) {
        presentedRef.current = true;
      } else if (!wasVisible) {
        // Each open occurrence starts unpresented until Sheet can present it.
        presentedRef.current = false;
      }
      return;
    }
    if (!wasVisible || presentedRef.current) {
      return;
    }
    clearTimer();
    setDismissed(true);
  }, [visible, effectiveVisible, clearTimer]);

  useEffect(
    () => () => {
      clearTimer();
    },
    [clearTimer]
  );

  const onDismiss = useCallback(() => {
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setDismissed(true);
    }, SHEET_TOUCH_SETTLE_MS);
  }, [clearTimer]);

  return { mounted: visible || !dismissed, onDismiss };
}
