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
 * Creates a debounced poller used to reload incrementally updated board state.
 *
 * Scheduling and error-handling invariants:
 * - At most one read runs at a time. Invalidations set `dirty`; invalidations
 *   during a read schedule a single follow-up read with `dirtyDelay` once it
 *   settles, while invalidations during a pending timer coalesce into that
 *   timer.
 * - `invalidate()` resets the retry budget on every call while the reader is
 *   active (between `start()` and `stop()`); calls before `start()` or after
 *   `stop()` return early without resetting it. A successful `handleValue`
 *   returning `true` also resets it; throwing takes the failure path instead.
 * - Failed reads retry with bounded exponential backoff (`500ms * 2^(retries - 1)`)
 *   only while the retry count is below `maxRetries`. `onError` is invoked only
 *   for non-dirty failures, so invalidations that arrive mid-failure are not
 *   reported as errors.
 * - Reads overtaken by `stop()` or by a newer read do not publish results or
 *   schedule follow-up work. `stop()` aborts the in-flight signal, clears timer
 *   and dirty state, and invokes `onStop()`.
 * - While stopped, `invalidate()` is a no-op and `start()` schedules the initial
 *   read after `START_DELAY`.
 */
export function createDebouncedReader(options: DebouncedReaderOptions) {
  let active = false;
  let dirty = false;
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingRead: AbortController | undefined;
  // Coalesces scheduling: never queue a timer while one is pending or a read is active.
  function schedule(delay: number) {
    if (!active || pendingRead || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, delay);
  }
  async function refresh() {
    // Guard against concurrent reads; an overtaken read is ignored below.
    if (!active || pendingRead) return;
    dirty = false;
    const request = new AbortController();
    pendingRead = request;
    let failed = false;
    try {
      const value = await options.read(request.signal);
      // Only publish/reset retries if this read was not overtaken by stop() or a newer read.
      if (pendingRead === request && options.handleValue(value)) retries = 0;
    } catch {
      // Suppress onError for stale reads and for failures followed by an invalidation.
      if (pendingRead === request && !dirty) {
        failed = true;
        options.onError?.();
      }
    } finally {
      // Clear or reschedule only if this read still owns the pending slot.
      if (pendingRead === request) {
        pendingRead = undefined;
        // Back off only while retries remain; otherwise a dirty flag schedules a fresh read.
        if (failed && retries < options.maxRetries) {
          retries++;
          schedule(RETRY_BASE_DELAY * 2 ** (retries - 1));
        } else if (dirty) schedule(options.dirtyDelay);
      }
    }
  }
  function invalidate(delay = options.dirtyDelay) {
    if (!active) return;
    // Active invalidations grant a fresh retry budget.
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
      // Abort the in-flight read and clear all pending/dirty state so late completion is ignored.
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
