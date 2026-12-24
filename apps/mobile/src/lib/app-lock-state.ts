/**
 * The app's own privacy lock, as the App Intents catalog, the app action
 * dispatcher, and the action consumer see it.
 *
 * Several readers, none of them a React component: the catalog publish checks
 * the gate immediately before it writes, the launch clear runs from the one
 * place that observes the status, the app action dispatcher asks whether a
 * request may run before it resolves data or shows a confirmation, and the
 * parked-action consumer waits for the gate to open before taking a request. A
 * module-level value is what lets them work without a render. It carries no
 * imports on purpose — the unlock provider is above everything, and every
 * module it reached would load the native bridge and the whole Expo runtime
 * into the provider's own tests.
 *
 * The value is the provider's status, not a boolean, because "not yet known" is
 * a third state: `AppUnlockScene` hides the tree for every status except
 * `'unlocked'`, so a launch that is still reading the preference is showing the
 * lock surface. Treating that as unlocked is exactly how a catalog persisted by
 * the previous process stays readable for the length of the keychain read.
 *
 * The provider also pushes the lock's enabled flag, its background interval,
 * and the instant the app left the foreground. Keeping those here lets a reader
 * see that the background window has expired (or that the clock moved backwards)
 * the moment it happens, without waiting for a React effect to publish a new
 * status.
 */
export type AppLockStatus = 'preference-loading' | 'locked' | 'unlocked';

let status: AppLockStatus = 'preference-loading';
let enabled = false;
let intervalMs = 0;
let backgroundedAt: number | null = null;
// Latches an expired or rolled-back foreground return so a later clock advance
// inside the interval cannot let a stale unlocked write lift the lock.
let windowLockLatched = false;

const listeners = new Set<() => void>();

function notifyAppLockStateListeners(): void {
  const notified = [...listeners];
  for (const listener of notified) {
    listener();
  }
}

/** Subscribes to lock-state changes. Returns an unsubscribe function. */
export function subscribeAppLockState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The current lock status, evaluating an in-flight background window against
 * the clock.
 *
 * While the preference is still loading the status is `'preference-loading'`
 * and the caller owns whether to fail closed. Once unlocked, a recorded
 * background timestamp whose grace interval has elapsed — or a clock rollback
 * that makes the elapsed time negative — reports `'locked'` immediately, even
 * before the provider's React state reflects the edge.
 */
export function getAppLockStatus(now: number = Date.now()): AppLockStatus {
  if (status !== 'unlocked') {
    return status;
  }
  if (!enabled || backgroundedAt === null) {
    return 'unlocked';
  }
  const elapsed = now - backgroundedAt;
  return elapsed < 0 || elapsed >= intervalMs ? 'locked' : 'unlocked';
}

/** Whether the app is known to be unlocked, which is the only state that publishes. */
export function isCatalogPublishAllowed(): boolean {
  return getAppLockStatus() === 'unlocked';
}

/** Whether an active background window currently requires the lock. */
function isBackgroundWindowEngaged(now: number = Date.now()): boolean {
  if (windowLockLatched) {
    return true;
  }
  if (!enabled || backgroundedAt === null) {
    return false;
  }
  const elapsed = now - backgroundedAt;
  return elapsed < 0 || elapsed >= intervalMs;
}

/**
 * Publishes the provider's status.
 *
 * Any status other than `'unlocked'` closes the gate. A repeated `'unlocked'`
 * publish is a state commit rather than an unlock, so it keeps any recorded
 * background window. Only an actual transition out of `'locked'` retires the
 * window, and never while the background window itself requires the lock or a
 * foreground return already latched it: a stale status write must not lift a
 * lock the foreground check just engaged.
 */
export function setAppLockStatus(next: AppLockStatus): void {
  if (next === 'unlocked') {
    if (status === 'locked' && isBackgroundWindowEngaged()) {
      return;
    }
    if (status === 'locked') {
      backgroundedAt = null;
      windowLockLatched = false;
    }
  }
  status = next;
  notifyAppLockStateListeners();
}

/** Retires the background window after an explicit unlock completes. */
export function clearAppLockBackgroundWindow(): void {
  backgroundedAt = null;
  windowLockLatched = false;
  notifyAppLockStateListeners();
}

/**
 * Publishes whether the device lock preference is on.
 *
 * Turning it off drops the window. Syncing the initial `false` while the
 * preference is still loading keeps the recorded timestamp so a lock enabled
 * later in the same stay still sees when the app left.
 */
export function setAppLockEnabled(next: boolean): void {
  const wasEnabled = enabled;
  enabled = next;
  if (wasEnabled && !next) {
    backgroundedAt = null;
    windowLockLatched = false;
  }
  notifyAppLockStateListeners();
}

/**
 * Publishes both the provider's status and preference in one call.
 *
 * The preference is applied before the status: disabling the lock drops the
 * window first, so a disable save that lands while the lock stands can publish
 * `'unlocked'` instead of being held by the window it just turned off.
 */
export function syncAppLockState(nextStatus: AppLockStatus, nextEnabled: boolean): void {
  setAppLockEnabled(nextEnabled);
  setAppLockStatus(nextStatus);
}

/** Publishes how long the app may stay in the background before the lock engages. */
export function setAppLockInterval(nextIntervalMs: number): void {
  intervalMs = nextIntervalMs;
  notifyAppLockStateListeners();
}

/**
 * Records the instant the app left the foreground.
 *
 * The timestamp is kept even while the preference is still loading, so a lock
 * enabled later in the same background stay still sees when the app left.
 * Readers ignore it while the preference is off.
 */
export function recordAppBackgroundedAt(now: number = Date.now()): number {
  backgroundedAt = now;
  notifyAppLockStateListeners();
  return now;
}

/**
 * Reconciles a return to the foreground against the background window.
 *
 * An unexpired return clears the timestamp so staying in the foreground does
 * not later expire. An expired return, or a clock that moved backwards across
 * it, closes the lock synchronously and latches the engagement so readers see
 * the lock before React runs and a stale unlocked write cannot lift it.
 */
export function handleAppDidBecomeActive(now: number = Date.now()): number {
  if (backgroundedAt === null) {
    return now;
  }
  if (!enabled) {
    // Keep the timestamp while the preference is still loading, so a lock
    // enabled later in the same stay still sees when the app left.
    if (status !== 'preference-loading') {
      backgroundedAt = null;
      notifyAppLockStateListeners();
    }
    return now;
  }
  const elapsed = now - backgroundedAt;
  if (elapsed >= 0 && elapsed < intervalMs) {
    backgroundedAt = null;
  } else {
    status = 'locked';
    windowLockLatched = true;
  }
  notifyAppLockStateListeners();
  return now;
}

/** Restores the module-level state to a fresh launch. Intended for providers and tests. */
export function resetAppLockState(nextIntervalMs = 0): void {
  status = 'preference-loading';
  enabled = false;
  intervalMs = nextIntervalMs;
  backgroundedAt = null;
  windowLockLatched = false;
  notifyAppLockStateListeners();
}
