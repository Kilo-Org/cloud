/**
 * Shared barrier for the iOS App Tracking Transparency decision. Dependency
 * free so both the AppsFlyer startup path and the prompt hook can observe the
 * same settlement without importing each other.
 */
type TrackingDecisionBarrier =
  | { settled: false; promise: Promise<boolean>; resolve: (settled: boolean) => void }
  | { settled: true; promise: Promise<boolean> };

function createPendingBarrier(): TrackingDecisionBarrier {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  return {
    settled: false,
    promise,
    resolve: (settled: boolean) => {
      resolve(settled);
    },
  };
}

let barrier: TrackingDecisionBarrier = createPendingBarrier();
let resetCount = 0;

export function isTrackingDecisionSettled(): boolean {
  return barrier.settled;
}

/**
 * Resolves to `true` when the decision settles, or `false` when teardown
 * resets the barrier before a decision is made. Waiters must not treat a
 * reset as a successful decision.
 */
export function whenTrackingDecisionSettled(): Promise<boolean> {
  return barrier.promise;
}

/** Monotonic count of barrier resets, so startup can detect a reset during a native read. */
export function trackingDecisionResetCount(): number {
  return resetCount;
}

/** Idempotently marks the current barrier settled and releases its waiters. */
export function resolveTrackingDecision(): void {
  if (barrier.settled) {
    return;
  }
  const { promise, resolve } = barrier;
  barrier = { settled: true, promise };
  resolve(true);
}

/**
 * Releases any waiter on the previous barrier (as aborted, so its timer can
 * clear immediately), then replaces it with a fresh pending barrier.
 */
export function resetTrackingDecision(): void {
  resetCount += 1;
  const previous = barrier;
  if (!previous.settled) {
    previous.resolve(false);
  }
  barrier = createPendingBarrier();
}
