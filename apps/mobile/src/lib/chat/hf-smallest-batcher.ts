/** How long results are coalesced before one state commit. */
export const SMALLEST_PUBLISH_WINDOW_MS = 16;

export type SmallestDownloadBatcher = {
  /** Records a settled row and schedules one commit for the current window. */
  readonly add: (key: string, value: number | undefined) => void;
  /** Commits any pending results immediately. */
  readonly flush: () => void;
  /** Drops pending results and ignores later adds. */
  readonly dispose: () => void;
};

/**
 * Coalesces settled row sizes into one commit per short window. Repeated keys
 * keep the latest value, and disposing cancels the pending window so a stale
 * batch cannot publish after the list changes.
 */
export function createSmallestDownloadBatcher(options: {
  readonly onCommit: (updates: ReadonlyMap<string, number | undefined>) => void;
  readonly windowMs?: number;
}): SmallestDownloadBatcher {
  const windowMs = options.windowMs ?? SMALLEST_PUBLISH_WINDOW_MS;
  let pending = new Map<string, number | undefined>();
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  let disposed = false;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const commit = (): void => {
    clearTimer();
    if (disposed || pending.size === 0) {
      return;
    }
    const batch = pending;
    pending = new Map();
    options.onCommit(batch);
  };

  return {
    add(key, value) {
      if (disposed) {
        return;
      }
      pending.set(key, value);
      timer ??= setTimeout(commit, windowMs);
    },
    flush() {
      commit();
    },
    dispose() {
      disposed = true;
      clearTimer();
      pending.clear();
    },
  };
}
