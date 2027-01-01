const START_DELAY = 100;
const RETRY_BASE_DELAY = 500;

type DebouncedReaderOptions = {
  maxRetries: number;
  dirtyDelay: number;
  read: (signal: AbortSignal) => Promise<unknown>;
  /**
   * Handles a read result and returns whether it resets the retry budget.
   * Throwing routes the read through the failure path.
   */
  handleValue: (value: unknown) => boolean;
  onError?: () => void;
  onInvalidate?: () => void;
  onStop?: () => void;
};

/**
 * Creates a debounced reader that coalesces invalidations into a single
 * scheduled read or an in-flight read.
 *
 * Lifecycle and retry semantics:
 * - Invalidations arriving while a timer is pending or a read is in flight are
 *   coalesced: at most one timer is scheduled and no concurrent reads run. An
 *   invalidation during an in-flight read marks it dirty, so a follow-up read is
 *   scheduled with `dirtyDelay` after the in-flight read settles.
 * - The retry budget resets to zero whenever `handleValue` returns `true` and
 *   whenever `invalidate()` is called. Failed reads retry at most `maxRetries`
 *   times with 500 ms exponential backoff. `handleValue` returning `false` neither
 *   consumes a retry nor resets the budget.
 * - If a read fails after an invalidation marked it dirty while in flight,
 *   `onError` is suppressed and no retry is consumed; the dirty follow-up is
 *   scheduled after `dirtyDelay` instead.
 * - `invalidate()` marks an in-flight read dirty without aborting it. `stop()`
 *   aborts the in-flight `AbortSignal`, ignores its later result or rejection,
 *   clears pending timer and read state, calls `onStop`, and makes subsequent
 *   `invalidate()` calls no-ops until `start()`.
 * - Calling `start()` after `stop()` schedules a fresh read without waiting for
 *   the previously aborted promise; stale results or errors from the old request
 *   never reach `handleValue` or `onError`.
 */
export function createDebouncedReader(options: DebouncedReaderOptions) {
  let active = false;
  let dirty = false;
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingRead: AbortController | undefined;
  function schedule(delay: number) {
    if (!active || pendingRead || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, delay);
  }
  async function refresh() {
    if (!active || pendingRead) return;
    dirty = false;
    const request = new AbortController();
    pendingRead = request;
    let failed = false;
    try {
      const value = await options.read(request.signal);
      if (pendingRead === request && options.handleValue(value)) retries = 0;
    } catch {
      if (pendingRead === request && !dirty) {
        failed = true;
        options.onError?.();
      }
    } finally {
      if (pendingRead === request) {
        pendingRead = undefined;
        if (failed && retries < options.maxRetries) {
          retries++;
          schedule(RETRY_BASE_DELAY * 2 ** (retries - 1));
        } else if (dirty) schedule(options.dirtyDelay);
      }
    }
  }
  function invalidate(delay = options.dirtyDelay) {
    if (!active) return;
    retries = 0;
    dirty = true;
    options.onInvalidate?.();
    schedule(delay);
  }
  return {
    start() {
      active = true;
      invalidate(START_DELAY);
    },
    invalidate,
    stop() {
      pendingRead?.abort();
      pendingRead = undefined;
      active = false;
      dirty = false;
      clearTimeout(timer);
      timer = undefined;
      options.onStop?.();
    },
  };
}
