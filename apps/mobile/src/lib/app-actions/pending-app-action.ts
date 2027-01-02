// The single pending in-app action slot.
//
// Two writers park here: the URL rails (`action-url-handler.ts`) when an action
// URL arrives, and the dispatcher when a `StartAgent` run finishes into a
// session the app must show. One reader consumes it: the tabs layout, the one
// place that holds both the router and the live session list.
//
// Shaped like the pending deep-link slot (`deep-link-launch.ts`): one value, an
// observable store for `useSyncExternalStore`, consumed once.

import {
  getActiveAccountUserId,
  subscribeActiveAccountUserId,
} from '@/lib/auth/active-account-state';
import {
  currentAuthEpoch,
  isCurrentAuthEpoch,
  subscribeAuthEpochChange,
} from '@/lib/auth/auth-epoch';
import { isSignOutActive, subscribeSignOutActive } from '@/lib/auth/sign-out-state';

import { type AppActionRequest } from './app-action-contract';

type PendingAppActionSlot = {
  request: AppActionRequest;
  authEpoch: number;
  userId: string | null;
};

let pendingSlot: PendingAppActionSlot | null = null;

// Observable slot: listeners are notified whenever the pending slot changes, so
// the tabs layout reacts through `useSyncExternalStore` instead of waiting for
// an unrelated dependency change (the list settling, a token refresh).
const pendingAppActionListeners = new Set<() => void>();

function notifyPendingAppActionListeners(): void {
  for (const listener of pendingAppActionListeners) {
    listener();
  }
}

function clearPendingSlot(): void {
  if (pendingSlot === null) {
    return;
  }
  pendingSlot = null;
  notifyPendingAppActionListeners();
}

function isSlotStale(slot: PendingAppActionSlot): boolean {
  if (isSignOutActive() || !isCurrentAuthEpoch(slot.authEpoch)) {
    return true;
  }
  return slot.userId !== null && slot.userId !== getActiveAccountUserId();
}

/**
 * Park a request for the tabs consumer. A newer request replaces the slot.
 * Requests arriving while sign-out teardown is active or the app is settled
 * signed out are refused so they can never open for a different account.
 * Returns whether the request was parked.
 */
export function setPendingAppAction(request: AppActionRequest): boolean {
  if (isSignOutActive()) {
    return false;
  }
  pendingSlot = {
    request,
    authEpoch: currentAuthEpoch(),
    userId: getActiveAccountUserId(),
  };
  notifyPendingAppActionListeners();
  return true;
}

/** Current request without consuming it. Snapshot for `useSyncExternalStore`. */
export function getPendingAppAction(): AppActionRequest | null {
  if (pendingSlot === null || isSlotStale(pendingSlot)) {
    return null;
  }
  return pendingSlot.request;
}

/**
 * Consume-and-clear. The tabs consumer calls this before it navigates (or
 * dispatches) so a later back-gesture or an unrelated re-render cannot re-fire
 * the action. A stale request is cleared and reported as absent.
 */
export function takePendingAppAction(): AppActionRequest | null {
  const slot = pendingSlot;
  if (slot === null) {
    return null;
  }
  pendingSlot = null;
  notifyPendingAppActionListeners();
  return isSlotStale(slot) ? null : slot.request;
}

subscribeSignOutActive(() => {
  if (isSignOutActive()) {
    clearPendingSlot();
  }
});

subscribeAuthEpochChange(() => {
  if (pendingSlot !== null && !isCurrentAuthEpoch(pendingSlot.authEpoch)) {
    clearPendingSlot();
  }
});

subscribeActiveAccountUserId(() => {
  if (pendingSlot === null) {
    return;
  }
  const userId = getActiveAccountUserId();
  if (pendingSlot.userId === null) {
    if (userId !== null && !isSignOutActive() && isCurrentAuthEpoch(pendingSlot.authEpoch)) {
      // A cold-launch request parked before auth settled belongs to the first
      // restored account; a later sign-out or switch drops it.
      pendingSlot = { ...pendingSlot, userId };
    }
    return;
  }
  if (pendingSlot.userId !== userId) {
    clearPendingSlot();
  }
});

/** Subscribe to pending-slot changes. Returns an unsubscribe function. */
export function subscribePendingAppAction(listener: () => void): () => void {
  pendingAppActionListeners.add(listener);
  return () => {
    pendingAppActionListeners.delete(listener);
  };
}
