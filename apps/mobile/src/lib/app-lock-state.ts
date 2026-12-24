/**
 * The app's own privacy lock, as non-React readers see it.
 *
 * Any consumer that cannot read React context — the App Intents catalog
 * publish, the launch clear, and the external app-action dispatch — reads the
 * status here. A module-level value is what lets them work without a render.
 * It carries no imports on purpose — the unlock provider is above everything,
 * and every module it reached would load the native bridge and the whole Expo
 * runtime into the provider's own tests.
 *
 * The value is the provider's status, not a boolean, because "not yet known" is
 * a third state: `AppUnlockScene` hides the tree for every status except
 * `'unlocked'`, so a launch that is still reading the preference is showing the
 * lock surface. Treating that as unlocked is exactly how a catalog persisted by
 * the previous process stays readable for the length of the keychain read.
 */
export type AppLockStatus = 'preference-loading' | 'locked' | 'unlocked';

let status: AppLockStatus = 'preference-loading';
const listeners = new Set<() => void>();

/** The current privacy-lock status. */
export function getAppLockStatus(): AppLockStatus {
  return status;
}

/** Whether the app is known to be unlocked, which is the only state that acts. */
export function isAppUnlocked(): boolean {
  return status === 'unlocked';
}

/** Whether the app is known to be unlocked, which is the only state that publishes. */
export function isCatalogPublishAllowed(): boolean {
  return isAppUnlocked();
}

/** Subscribe to status changes for consumers that cannot read React context. */
export function subscribeAppLockStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Publishes the provider's status.
 *
 * A value other than `'unlocked'` closes the gate: the publish refuses, and the
 * caller wipes what the previous status left readable.
 */
export function setAppLockStatus(next: AppLockStatus): void {
  if (status === next) {
    return;
  }
  status = next;
  for (const listener of listeners) {
    listener();
  }
}
