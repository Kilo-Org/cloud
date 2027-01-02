/**
 * The app's own privacy lock, as code outside React sees it.
 *
 * Two readers, neither a React component: the catalog publish checks the gate
 * immediately before it writes, and an externally requested agent start waits for
 * it. A module-level value is what lets them work without a render, and
 * `AppUnlockProvider` publishes its status synchronously on every transition so
 * these readers observe a lock before React flushes effects. It carries no imports on
 * purpose: the unlock provider is above everything, and every module it reached
 * would load the native bridge and the whole Expo runtime into the provider's own
 * tests.
 *
 * The value is the provider's status, not a boolean, because "not yet known" is
 * a third state: `AppUnlockScene` hides the tree for every status except
 * `'unlocked'`, so a launch that is still reading the preference is showing the
 * lock surface. Treating that as unlocked is exactly how a catalog persisted by
 * the previous process stays readable for the length of the keychain read.
 */
export type AppLockStatus = 'preference-loading' | 'locked' | 'unlocked';

let status: AppLockStatus = 'preference-loading';
const unlockListeners = new Set<() => void>();

/** Whether the app is known to be unlocked, which is the only state that opens a gate. */
export function isAppUnlocked(): boolean {
  return status === 'unlocked';
}

/**
 * Resolves true once the app is unlocked, or false when it still is not after
 * `timeoutMs`. A launch reads the preference first, so an unknown status waits
 * like a locked one.
 */
export function whenAppUnlocked(timeoutMs: number): Promise<boolean> {
  if (isAppUnlocked()) {
    return Promise.resolve(true);
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const finish = (unlocked: boolean): void => {
    clearTimeout(timer);
    unlockListeners.delete(onUnlock);
    resolve(unlocked);
  };
  const onUnlock = (): void => {
    finish(true);
  };
  const timer = setTimeout(() => {
    finish(false);
  }, timeoutMs);
  unlockListeners.add(onUnlock);
  return promise;
}

/**
 * Publishes the provider's status.
 *
 * A value other than `'unlocked'` closes the gate: the publish refuses, and the
 * caller wipes what the previous status left readable.
 */
export function setAppLockStatus(next: AppLockStatus): void {
  status = next;
  if (next === 'unlocked') {
    for (const listener of unlockListeners) {
      listener();
    }
  }
}
