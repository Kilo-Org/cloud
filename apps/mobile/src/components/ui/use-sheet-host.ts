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
 */
export function useSheetHost(visible: boolean): SheetHost {
  const appUnlocked = useAppUnlocked();
  const [dismissed, setDismissed] = useState(!visible);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Whether the current open occurrence reached the native sheet. Sheet never
  // presents while App Lock is locked or loading, and never reports a dismissal
  // for a sheet that never presented, so closing such a host drops it directly.
  const presentedRef = useRef(false);

  const clearTimer = useCallback(() => {
    if (timerRef.current === null) {
      return;
    }
    clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  useEffect(() => {
    if (!visible) {
      return;
    }
    clearTimer();
    setDismissed(false);
    if (appUnlocked) {
      presentedRef.current = true;
    }
  }, [visible, appUnlocked, clearTimer]);

  useEffect(() => {
    if (visible) {
      return;
    }
    if (!presentedRef.current) {
      setDismissed(true);
    }
    presentedRef.current = false;
  }, [visible]);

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
