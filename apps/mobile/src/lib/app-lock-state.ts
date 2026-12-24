/**
 * The app's own privacy lock, as the App Intents catalog and headless app
 * actions see it.
 *
 * Two readers, neither a React component: the catalog publish checks the gate
 * immediately before it writes, and the launch clear runs from the one place
 * that observes the status. A module-level value is what lets both work without
 * a render. It carries no imports on purpose — the unlock provider is above
 * everything, and every module it reached would load the native bridge and the
 * whole Expo runtime into the provider's own tests.
 *
 * The value is the provider's status, not a boolean, because "not yet known" is
 * a third state: `AppUnlockScene` hides the tree for every status except
 * `'unlocked'`, so a launch that is still reading the preference is showing the
 * lock surface. Treating that as unlocked is exactly how a catalog persisted by
 * the previous process stays readable for the length of the keychain read.
 *
 * A snapshot carries the two facts headless callers need to gate on their own
 * schedule: whether a locked attempt already failed or was cancelled (so a
 * waiting request refuses instead of blocking on a retry), and when an unlocked
 * app's background interval expires (so the gate closes at the deadline even
 * before `AppState` fires `active` and the provider re-locks).
 */
export type AppLockStatus = 'preference-loading' | 'locked' | 'unlocked';

export type AppLockSnapshot =
  | { status: 'preference-loading' }
  | { status: 'locked'; unlockOutcome: 'failed' | 'cancelled' | null }
  | { status: 'unlocked'; backgroundLockDeadline: number | null };

/** How long a headless request waits for a pending unlock to settle. */
export const APP_LOCK_WAIT_TIMEOUT_MS = 30_000;

let snapshot: AppLockSnapshot = { status: 'preference-loading' };

const listeners = new Set<() => void>();

function snapshotsEqual(a: AppLockSnapshot, b: AppLockSnapshot): boolean {
  if (a.status !== b.status) {
    return false;
  }
  if (a.status === 'locked' && b.status === 'locked') {
    return a.unlockOutcome === b.unlockOutcome;
  }
  if (a.status === 'unlocked' && b.status === 'unlocked') {
    return a.backgroundLockDeadline === b.backgroundLockDeadline;
  }
  return true;
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

/** Current lock snapshot. */
export function getAppLockSnapshot(): AppLockSnapshot {
  return snapshot;
}

/** Current status, for callers that only need the lock/loading distinction. */
export function getAppLockStatus(): AppLockStatus {
  return snapshot.status;
}

/** Publish a new snapshot and wake any waiting headless request. */
export function setAppLockSnapshot(next: AppLockSnapshot): void {
  if (snapshotsEqual(snapshot, next)) {
    return;
  }
  snapshot = next;
  notifyListeners();
}

/** Subscribe to snapshot changes. Returns an unsubscribe function. */
export function subscribeAppLock(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether the app is known to be unlocked, which is the only state that publishes. */
export function isCatalogPublishAllowed(): boolean {
  return snapshot.status === 'unlocked';
}

/**
 * Whether the app is unlocked right now. An unlocked snapshot still closes at
 * its background deadline, even if the foreground event has not re-locked it.
 */
export function isAppLockUnlocked(now: number = Date.now()): boolean {
  if (snapshot.status !== 'unlocked') {
    return false;
  }
  return snapshot.backgroundLockDeadline === null || now < snapshot.backgroundLockDeadline;
}

/**
 * Wait, boundedly, for the app to be unlocked.
 *
 * Resolves true immediately when unlocked, or as soon as an unlock completes.
 * Resolves false immediately on a failed or cancelled unlock attempt, and when
 * the bound elapses. A request that arrives during cold-start
 * `preference-loading`, or after an unlocked app's background deadline has
 * expired before the provider re-locks it, waits for the preference read and
 * unlock attempt to settle.
 */
export function waitForAppUnlock(timeoutMs: number = APP_LOCK_WAIT_TIMEOUT_MS): Promise<boolean> {
  const startedAt = Date.now();
  if (isAppLockUnlocked(startedAt)) {
    return Promise.resolve(true);
  }
  if (snapshot.status === 'locked' && snapshot.unlockOutcome !== null) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    const finish = (unlocked: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      unsubscribe();
      resolve(unlocked);
    };
    const scheduleTimeout = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      const delay = Math.max(0, startedAt + timeoutMs - Date.now());
      timer = setTimeout(() => {
        finish(false);
      }, delay);
    };
    const arm = (): void => {
      const current = Date.now();
      if (isAppLockUnlocked(current)) {
        finish(true);
        return;
      }
      if (snapshot.status === 'locked' && snapshot.unlockOutcome !== null) {
        finish(false);
        return;
      }
      scheduleTimeout();
    };
    const unsubscribe = subscribeAppLock(arm);
    arm();
  });
}

/**
 * Publishes the provider's status for older callers that only carry the status.
 *
 * A value other than `'unlocked'` closes the gate: the publish refuses, and the
 * caller wipes what the previous status left readable.
 */
export function setAppLockStatus(next: AppLockStatus): void {
  // Status-only callers may repeat the provider's status after a render. Keep
  // the richer snapshot the provider published instead of clobbering its
  // unlock outcome or background deadline.
  if (snapshot.status === next) {
    return;
  }
  if (next === 'preference-loading') {
    setAppLockSnapshot({ status: 'preference-loading' });
  } else if (next === 'locked') {
    setAppLockSnapshot({ status: 'locked', unlockOutcome: null });
  } else {
    setAppLockSnapshot({ status: 'unlocked', backgroundLockDeadline: null });
  }
}
