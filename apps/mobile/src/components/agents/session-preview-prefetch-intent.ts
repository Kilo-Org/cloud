/**
 * How long a press must stay down before it counts as long-press intent for
 * the session preview. Press-in only starts a timer; a quick tap or scroll
 * start cancels it before any transcript request is issued.
 */
export const SESSION_PREVIEW_PREFETCH_HOLD_MS = 300;

export type PreviewPrefetchIntent = {
  /** Arm the hold timer; duplicate arms before it fires are ignored. */
  start: (run: () => void) => void;
  /** Cancel a pending hold timer without allowing a duplicate prefetch. */
  cancel: () => void;
  /** Fire immediately (long-press/manage action) unless this gesture already fired. */
  fireNow: (run: () => void) => void;
  /** Clear the pending timer and allow a fresh gesture to prefetch again. */
  reset: () => void;
};

/**
 * Per-gesture hold-intent scheduler for the preview transcript prefetch.
 * The timer is bounded to one pending fire, and `fireNow` suppresses a second
 * prefetch when the timer already ran for the same gesture.
 */
export function createPreviewPrefetchIntent(
  delayMs = SESSION_PREVIEW_PREFETCH_HOLD_MS
): PreviewPrefetchIntent {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let fired = false;

  const clearTimer = () => {
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return {
    start(run) {
      if (fired || timer != null) {
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        fired = true;
        run();
      }, delayMs);
    },
    cancel() {
      clearTimer();
    },
    fireNow(run) {
      clearTimer();
      if (fired) {
        return;
      }
      fired = true;
      run();
    },
    reset() {
      clearTimer();
      fired = false;
    },
  };
}
