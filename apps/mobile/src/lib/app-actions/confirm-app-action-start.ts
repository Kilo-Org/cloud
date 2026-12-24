// The confirmation an externally requested `StartAgent` has to pass before the
// app creates a session.
//
// The native entry points (Siri, Shortcuts, the Action button, Control Center,
// a widget button, an action URL) reach the dispatcher without any screen, so
// the person never sees the request. This module gates the request on the app
// being active and unlocked, then hands it to the mounted host that draws the
// prompt, repository, and session id.

import { AppState, type AppStateStatus } from 'react-native';

import { isAppUnlocked, subscribeAppLockStatus } from '@/lib/app-lock-state';

import { requestAppActionStartConfirm, type StartConfirmationInput } from './start-confirm';

export type { StartConfirmationInput } from './start-confirm';

/** How long a backgrounded or locked request waits to become actionable. */
const ACTIVATION_TIMEOUT_MS = 10_000;

/**
 * Wait until the app is attached to an activity and unlocked.
 *
 * A backgrounded app launches its main activity for the confirmation. The
 * confirmation surface must not present before the activity attaches, and the
 * privacy lock gates the same surface: it must not open until the lock reports
 * unlocked. A foreground transition can synchronously lock the app inside the
 * provider's listener, so the active check is deferred one microtask to
 * observe that update. False on the bound: the request is then refused rather
 * than left hanging.
 */
export function waitUntilActiveAndUnlocked(): Promise<boolean> {
  if (AppState.currentState === 'active' && isAppUnlocked()) {
    return Promise.resolve(true);
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  let unsubscribeAppState: (() => void) | null = null;
  let unsubscribeLock: (() => void) | null = null;
  const finish = (ready: boolean): void => {
    if (settled) {
      return;
    }
    settled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    unsubscribeAppState?.();
    unsubscribeLock?.();
    unsubscribeLock = null;
    resolve(ready);
  };
  const check = (): void => {
    if (AppState.currentState === 'active' && isAppUnlocked()) {
      finish(true);
    }
  };
  timer = setTimeout(() => {
    finish(false);
  }, ACTIVATION_TIMEOUT_MS);
  unsubscribeLock = subscribeAppLockStatus(check);
  const subscription = AppState.addEventListener('change', (state: AppStateStatus) => {
    if (state === 'active') {
      // Let the provider's synchronous foreground lock settle before acting.
      queueMicrotask(check);
    }
  });
  unsubscribeAppState = (): void => {
    subscription.remove();
  };
  check();
  return promise;
}

/**
 * Ask the person to confirm a `StartAgent` request another surface sent.
 * Resolves true on Continue, false on Cancel, on dismissal, when the app
 * relocks, and when no confirmation surface is mounted.
 *
 * A request that arrives while the app is backgrounded or locked waits for the
 * app to become active and unlocked; an app that does not inside the bound
 * resolves false, so the request is refused instead of left unanswered.
 *
 * The dispatcher only calls `startAgent` after this resolves true, so a
 * confirmed run is the one the person agreed to.
 */
export async function confirmAppActionStart(input: StartConfirmationInput): Promise<boolean> {
  if (!(await waitUntilActiveAndUnlocked())) {
    return false;
  }
  // The app can re-lock, or leave the foreground, between the gate resolving
  // and this continuation: never present the confirmation over the lock
  // surface.
  if (AppState.currentState !== 'active' || !isAppUnlocked()) {
    return false;
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const id = requestAppActionStartConfirm(input, resolve);
  if (id === null) {
    return false;
  }
  return promise;
}
