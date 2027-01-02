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
