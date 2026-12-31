export type TrialStatusPrefetch = {
  /** Resolves when the lookup finishes or the SSR deadline aborts it. */
  ready: Promise<void>;
};

/**
 * Starts a single bounded trial-status lookup without blocking the caller.
 * The abort signal is triggered only when the deadline expires, so a client
 * query can still fetch promptly if the server lookup is slow or fails.
 */
export function startTrialStatusPrefetch({
  run,
  timeoutMs,
}: {
  run: (signal: AbortSignal) => Promise<void>;
  timeoutMs: number;
}): TrialStatusPrefetch {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;

  const lookup = (async () => {
    try {
      await run(controller.signal);
    } catch {
      // `run` owns error reporting and abort handling.
    }
  })();

  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      controller.abort();
      resolve();
    }, timeoutMs);
  });

  const ready = Promise.race([lookup, deadline]).finally(() => {
    finished = true;
    if (timer !== undefined) clearTimeout(timer);
  });

  return { ready };
}
