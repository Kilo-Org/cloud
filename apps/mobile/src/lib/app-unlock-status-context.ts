import { createContext, useContext } from 'react';

export type AppLockStatus = 'preference-loading' | 'locked' | 'unlocked';

/**
 * The provider's App Lock state, without pulling in its native modules.
 *
 * Surfaces that render above the app's React tree (notably the native bottom
 * sheet window) need to disappear while the lock screen is up, but isolated
 * component tests render them without an `AppUnlockProvider`. Defaulting to
 * `'unlocked'` keeps those consumers unaffected; the provider supplies the real
 * status.
 */
export const AppUnlockStatusContext = createContext<AppLockStatus>('unlocked');

/** The provider's raw App Lock status, including while its preference loads. */
export function useAppLockStatus(): AppLockStatus {
  return useContext(AppUnlockStatusContext);
}

/** Whether the app is unlocked (and not still reading its preference). */
export function useAppUnlocked(): boolean {
  return useAppLockStatus() === 'unlocked';
}
