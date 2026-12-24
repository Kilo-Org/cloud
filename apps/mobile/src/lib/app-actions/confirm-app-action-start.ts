// The confirmation an externally requested `StartAgent` has to pass before the
// app creates a session.
//
// The native entry points (Siri, Shortcuts, the Action button, Control Center,
// a widget button, an action URL) reach the dispatcher without any screen, so
// the person never sees the request. This is the one surface that shows it:
// the prompt the request carries and the repository it targets, with a cancel
// answer that stops the run.

import { Alert, AppState, type AppStateStatus } from 'react-native';

import { i18n } from '@/i18n';
import { isAppUnlocked, subscribeAppLockStatus } from '@/lib/app-lock-state';

/** How long a backgrounded or locked request waits to become actionable. */
const ACTIVATION_TIMEOUT_MS = 10_000;

/**
 * Wait until the app is attached to an activity and unlocked.
 *
 * A backgrounded app launches its main activity for the confirmation. React
 * Native drops an alert that runs before the activity attaches
 * ("Tried to show an alert while not attached to an Activity"), and the promise
 * would never settle, so the confirmation waits for the active state first.
 * The privacy lock gates the same surface: the alert renders above the lock
 * scene, so it must not open until the lock reports unlocked. A foreground
 * transition can synchronously lock the app inside the provider's listener, so
 * the active check is deferred one microtask to observe that update. False on
 * the bound: the request is then refused rather than left hanging.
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

/** The fields of a `StartAgent` input the confirmation displays. */
export type StartConfirmationInput = {
  prompt: string;
  repository?: string;
  sessionId?: string;
};

/**
 * The prompt as one line and whole: the confirmation shows exactly the text the
 * run sends, so the alert body scrolls rather than hiding a tail.
 */
function displayPrompt(prompt: string): string {
  return prompt.replaceAll(/\s+/g, ' ').trim();
}

/** The repository the confirmation names: the request's, or the fallback. */
function displayRepository(repository: string | undefined): string {
  const named = repository?.trim();
  if (named === undefined || named.length === 0) {
    return i18n.t('appActions.start.confirmMostRecentRepository');
  }
  return named;
}

/**
 * Ask the person to confirm a `StartAgent` request another surface sent.
 * Resolves true on Continue, false on Cancel, on dismissal, and on a back press.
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
  // and this continuation: never open the alert over the lock surface.
  if (AppState.currentState !== 'active' || !isAppUnlocked()) {
    return false;
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const message = i18n.t('appActions.start.confirmMessage', {
    prompt: displayPrompt(input.prompt),
    repository: displayRepository(input.repository),
  });
  const session = input.sessionId?.trim();
  const confirmation = session
    ? `${message}\n\n${i18n.t('agentChat.session.title')}: ${session}`
    : message;
  Alert.alert(
    i18n.t('appActions.start.confirmTitle'),
    confirmation,
    [
      {
        text: i18n.t('common.cancel'),
        style: 'cancel',
        onPress: () => {
          resolve(false);
        },
      },
      {
        text: i18n.t('common.continue'),
        onPress: () => {
          // The app can lock while the alert is open; Continue only confirms
          // an unlocked app.
          resolve(isAppUnlocked());
        },
      },
    ],
    {
      cancelable: true,
      onDismiss: () => {
        resolve(false);
      },
    }
  );
  return promise;
}
