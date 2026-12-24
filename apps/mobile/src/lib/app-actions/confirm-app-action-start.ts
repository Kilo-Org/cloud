// The confirmation an externally requested `StartAgent` has to pass before the
// app creates a session.
//
// The native entry points (Siri, Shortcuts, the Action button, Control Center,
// a widget button, an action URL) reach the dispatcher without any screen, so
// the person never sees the request. This is the one surface that shows it:
// the prompt the request carries and the repository it targets, with a cancel
// answer that stops the run.
//
// The surface lives in the app's own confirmation host (`AppActionConfirmHost`)
// rather than the platform alert, so the app lock owns its whole lifetime: a
// lock that closes while the confirmation is open withdraws the request,
// resolves it false, and dismisses the surface instead of leaving it above the
// lock scene.

import { useSyncExternalStore } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import { i18n } from '@/i18n';
import { getAppLockSnapshot, isAppLockUnlocked, subscribeAppLock } from '@/lib/app-lock-state';

/** How long a backgrounded request waits for the app to reach an activity. */
const ACTIVATION_TIMEOUT_MS = 10_000;

/**
 * Wait until the app is attached to an activity.
 *
 * A backgrounded app launches its main activity for the confirmation. React
 * Native drops an alert that runs before the activity attaches
 * ("Tried to show an alert while not attached to an Activity"), and the promise
 * would never settle, so the confirmation waits for the active state first.
 * False on the bound: the request is then refused rather than left hanging.
 */
function waitUntilActive(): Promise<boolean> {
  if (AppState.currentState === 'active') {
    return Promise.resolve(true);
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  let settled = false;
  const finish = (active: boolean): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    unsubscribe();
    resolve(active);
  };
  const timer = setTimeout(() => {
    finish(false);
  }, ACTIVATION_TIMEOUT_MS);
  const subscription = AppState.addEventListener('change', (state: AppStateStatus) => {
    if (state === 'active') {
      finish(true);
    }
  });
  const unsubscribe = (): void => {
    subscription.remove();
  };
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
 * run sends, so the dialog body scrolls rather than hiding a tail.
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

/** One confirmation a mounted host has still to show. */
export type AppActionConfirmRequest = {
  id: number;
  title: string;
  message: string;
  /**
   * The request can no longer be answered: the app lock closed while its
   * surface was open, so the dialog goes out through its own dismissal.
   */
  dismissed: boolean;
};

// The module-level store. A request keeps its place until it is answered, or
// until a dismissed surface reports the finished dismissal, so the head keeps
// its identity while nothing changes — the `useSyncExternalStore` contract.
let requests: readonly AppActionConfirmRequest[] = [];
let nextRequestId = 1;
const listeners = new Set<() => void>();
const settleCallbacks = new Map<number, (confirmed: boolean) => void>();

/** `useSyncExternalStore` getSnapshot. Stable while the head is unchanged. */
export function getAppActionConfirmRequest(): AppActionConfirmRequest | undefined {
  return requests[0];
}

/** `useSyncExternalStore` subscribe: registers a listener and removes its handle. */
export function subscribeAppActionConfirm(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The oldest request still waiting for an answer, or none. */
export function useAppActionConfirmRequest(): AppActionConfirmRequest | undefined {
  return useSyncExternalStore(subscribeAppActionConfirm, getAppActionConfirmRequest);
}

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Enqueues a confirmation request and returns its id. The host draws requests
 * one at a time, oldest first, so a second request waits behind the first.
 *
 * `answer` is registered before the request is published, so a listener that
 * answers during the publish cannot fall into the gap between "the request is
 * visible" and "the request can be answered".
 */
function requestAppActionConfirm(
  request: { title: string; message: string },
  answer: (confirmed: boolean) => void
): number {
  const id = nextRequestId;
  nextRequestId += 1;
  settleCallbacks.set(id, answer);
  requests = [
    ...requests,
    { id, title: request.title, message: request.message, dismissed: false },
  ];
  notify();
  return id;
}

function settle(id: number, confirmed: boolean): void {
  const settleRequest = settleCallbacks.get(id);
  if (settleRequest === undefined) {
    return;
  }
  settleCallbacks.delete(id);
  settleRequest(confirmed);
}

/**
 * Delivers the answer a sheet report carries for the request with this id. A
 * request still waiting is settled once and removed, so a second press on the
 * still-rendered sheet cannot answer twice. A delivered answer for a dismissed
 * request removes it from the queue instead: the closure a press captured
 * before the lock closed still reports through the dialog after the fact, and
 * no sheet is left to dismiss the dismissed entry again.
 */
export function answerAppActionConfirm(id: number, confirmed: boolean): void {
  const request = requests.find(item => item.id === id);
  if (request === undefined) {
    return;
  }
  if (request.dismissed) {
    forgetAppActionConfirm(id);
    return;
  }
  requests = requests.filter(item => item.id !== id);
  notify();
  settle(id, confirmed);
}

/**
 * Closes a request whose answer can no longer be shown: a lock that engaged
 * while the confirmation was open. The caller waiting on the confirmation
 * resolves false immediately; only the drawn head keeps its place, marked
 * dismissed, so its surface leaves through its own dismissal report. A request
 * still waiting behind the head was never drawn and leaves the queue outright.
 */
function dismissAppActionConfirm(id: number): void {
  settle(id, false);
  const request = requests.find(item => item.id === id);
  if (request === undefined) {
    return;
  }
  requests =
    requests[0] === request
      ? requests.map(item => (item.id === id ? { ...item, dismissed: true } : item))
      : requests.filter(item => item.id !== id);
  notify();
}

/**
 * Removes the request with this id from the queue. The host calls it after a
 * dismissed request's sheet reported its dismissal; the head changes identity,
 * so a new request waiting behind it can be drawn.
 */
export function forgetAppActionConfirm(id: number): void {
  if (!requests.some(item => item.id === id)) {
    return;
  }
  requests = requests.filter(item => item.id !== id);
  notify();
}

/**
 * Settles everything still waiting. The host calls this as it tears down, so
 * a request never waits on a confirmation that can no longer appear.
 */
export function settleAllAppActionConfirms(confirmed: boolean): void {
  const pending = [...settleCallbacks.values()];
  settleCallbacks.clear();
  requests = [];
  notify();
  for (const settleRequest of pending) {
    settleRequest(confirmed);
  }
}

/**
 * Ask the person to confirm a `StartAgent` request another surface sent.
 * Resolves true on Continue, false on Cancel, on dismissal, on a back press,
 * and when the app lock closes while the confirmation is open.
 *
 * A request that arrives while the app is backgrounded waits for the app to
 * reach an activity; an app that does not reach one inside the bound resolves
 * false, so the request is refused instead of left unanswered.
 *
 * The dispatcher only calls `startAgent` after this resolves true, so a
 * confirmed run is the one the person agreed to.
 */
export async function confirmAppActionStart(input: StartConfirmationInput): Promise<boolean> {
  if (!(await waitUntilActive())) {
    return false;
  }
  // Re-verify after the foreground wait: returning from the background can
  // engage the lock before the confirmation surface exists.
  if (!isAppLockUnlocked()) {
    return false;
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  let unsubscribe: (() => void) | undefined = undefined;
  let settled = false;
  const settleCleanup = (): void => {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
    unsubscribe?.();
    unsubscribe = undefined;
  };
  const settleConfirmation = (confirmed: boolean): void => {
    if (settled) {
      return;
    }
    settled = true;
    settleCleanup();
    resolve(confirmed);
  };
  const message = i18n.t('appActions.start.confirmMessage', {
    prompt: displayPrompt(input.prompt),
    repository: displayRepository(input.repository),
  });
  const session = input.sessionId?.trim();
  const confirmation = session
    ? `${message}\n\n${i18n.t('agentChat.session.title')}: ${session}`
    : message;
  const requestId = requestAppActionConfirm(
    {
      title: i18n.t('appActions.start.confirmTitle'),
      message: confirmation,
    },
    settleConfirmation
  );
  // The confirmation follows the lock for its whole lifetime: a lock that
  // engages while the surface is open withdraws the request, and an unlocked
  // background deadline closes the answer at the deadline even before the
  // foreground event re-locks the provider.
  const checkLock = (): void => {
    const now = Date.now();
    if (!isAppLockUnlocked(now)) {
      dismissAppActionConfirm(requestId);
      return;
    }
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
    const current = getAppLockSnapshot();
    const deadline = current.status === 'unlocked' ? current.backgroundLockDeadline : null;
    if (deadline !== null) {
      deadlineTimer = setTimeout(checkLock, Math.max(0, deadline - now));
    }
  };
  // A listener that answered during the publish already settled and cleaned up
  // the confirmation, so there is nothing left to watch.
  if (!settleCallbacks.has(requestId)) {
    return promise;
  }
  unsubscribe = subscribeAppLock(checkLock);
  checkLock();
  return promise;
}
