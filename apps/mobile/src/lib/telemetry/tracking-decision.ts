/**
 * Shared barrier for the iOS App Tracking Transparency decision. Dependency
 * free so both the AppsFlyer startup path and the prompt hook can observe the
 * same settlement without importing each other.
 */
type TrackingDecisionBarrier =
  | { settled: false; promise: Promise<undefined>; resolve: () => void }
  | { settled: true; promise: Promise<undefined> };

function createPendingBarrier(): TrackingDecisionBarrier {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return {
    settled: false,
    promise,
    resolve: () => {
      resolve(undefined);
    },
  };
}

let barrier: TrackingDecisionBarrier = createPendingBarrier();

export function isTrackingDecisionSettled(): boolean {
  return barrier.settled;
}

export function whenTrackingDecisionSettled(): Promise<undefined> {
  return barrier.promise;
}

/** Idempotently marks the current barrier settled and releases its waiters. */
export function resolveTrackingDecision(): void {
  if (barrier.settled) {
    return;
  }
  const { promise, resolve } = barrier;
  barrier = { settled: true, promise };
  resolve();
}

/**
 * Releases any waiter on the previous barrier (so its timer can clear
 * immediately), then replaces it with a fresh pending barrier.
 */
export function resetTrackingDecision(): void {
  const previous = barrier;
  if (!previous.settled) {
    previous.resolve();
  }
  barrier = createPendingBarrier();
}
