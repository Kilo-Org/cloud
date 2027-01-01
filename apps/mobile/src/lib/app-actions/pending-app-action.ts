// The single pending in-app action slot.
//
// Two writers park here: the URL rails (`action-url-handler.ts`) when an action
// URL arrives, and the dispatcher when a `StartAgent` run finishes into a
// session the app must show. One reader consumes it: the tabs layout, the one
// place that holds both the router and the live session list.
//
// Shaped like the pending deep-link slot (`deep-link-launch.ts`): one value, an
// observable store for `useSyncExternalStore`, consumed once.
//
// The slot belongs to the account and auth generation that parked it. A value
// parked under one account never survives sign-out, an auth-epoch bump, or an
// owner-generation change into the next account.

import {
  currentAuthEpoch,
  isCurrentAuthEpoch,
  subscribeAuthEpochChange,
} from '@/lib/auth/auth-epoch';
import { isSignOutActive, subscribeSignOutActive } from '@/lib/auth/sign-out-state';
import { getAuthenticatedOwner, subscribeAuthenticatedOwner } from '@/lib/context-scope';

import { type AppActionRequest } from './app-action-contract';

/** The auth boundary a parked request was captured under. */
export type AppActionScope = {
  authEpoch: number;
  ownerGeneration: number;
  userId: string | null;
};

type PendingAppAction = {
  request: AppActionRequest;
  scope: AppActionScope;
};

let pendingAppAction: PendingAppAction | null = null;

// Observable slot: listeners are notified whenever the pending slot changes, so
// the tabs layout reacts through `useSyncExternalStore` instead of waiting for
// an unrelated dependency change (the list settling, a token refresh).
const pendingAppActionListeners = new Set<() => void>();

function notifyPendingAppActionListeners(): void {
  for (const listener of pendingAppActionListeners) {
    listener();
  }
}

/** Capture the auth boundary that must still be active to park or consume. */
export function capturePendingAppActionScope(): AppActionScope {
  const owner = getAuthenticatedOwner();
  return {
    authEpoch: currentAuthEpoch(),
    ownerGeneration: owner.generation,
    userId: owner.userId,
  };
}

/** Whether a captured scope still describes the active, signed-in boundary. */
export function isPendingAppActionScopeCurrent(scope: AppActionScope): boolean {
  if (isSignOutActive() || !isCurrentAuthEpoch(scope.authEpoch)) {
    return false;
  }
  const owner = getAuthenticatedOwner();
  return (
    owner.authEpoch === scope.authEpoch &&
    owner.generation === scope.ownerGeneration &&
    (scope.userId === null || scope.userId === owner.userId)
  );
}

/**
 * Keep a cold-start scope current once the owner is confirmed for the same
 * auth epoch and generation: bind the confirmed userId in place so the stored
 * request reference does not change.
 */
function syncPendingAppActionScope(scope: AppActionScope): boolean {
  if (!isPendingAppActionScopeCurrent(scope)) {
    return false;
  }
  if (scope.userId === null) {
    const userId = getAuthenticatedOwner().userId;
    if (userId !== null) {
      scope.userId = userId;
    }
  }
  return true;
}

/**
 * Park a request for the tabs consumer. A newer request replaces the slot.
 *
 * Refuses to park while sign-out is active, and ignores an explicitly captured
 * scope that is no longer current so an in-flight completion cannot park into
 * the next account or overwrite its slot.
 */
export function setPendingAppAction(
  request: AppActionRequest,
  expectedScope: AppActionScope = capturePendingAppActionScope()
): void {
  if (isSignOutActive() || !syncPendingAppActionScope(expectedScope)) {
    return;
  }
  pendingAppAction = { request, scope: expectedScope };
  notifyPendingAppActionListeners();
}

/** Drop the pending slot, notifying subscribers when it held a request. */
export function clearPendingAppAction(): void {
  if (pendingAppAction === null) {
    return;
  }
  pendingAppAction = null;
  notifyPendingAppActionListeners();
}

/** Current request without consuming it. Snapshot for `useSyncExternalStore`. */
export function getPendingAppAction(): AppActionRequest | null {
  const pending = pendingAppAction;
  if (pending === null) {
    return null;
  }
  if (!isPendingAppActionScopeCurrent(pending.scope)) {
    // Snapshot reads must stay side-effect free for React: report the stale
    // slot as empty without mutating store state or notifying subscribers.
    return null;
  }
  return pending.request;
}

/**
 * Consume-and-clear. The tabs consumer calls this before it navigates (or
 * dispatches) so a later back-gesture or an unrelated re-render cannot re-fire
 * the action.
 */
export function takePendingAppAction(): AppActionRequest | null {
  const pending = pendingAppAction;
  if (pending === null) {
    return null;
  }
  pendingAppAction = null;
  if (!syncPendingAppActionScope(pending.scope)) {
    notifyPendingAppActionListeners();
    return null;
  }
  notifyPendingAppActionListeners();
  return pending.request;
}

/** Subscribe to pending-slot changes. Returns an unsubscribe function. */
export function subscribePendingAppAction(listener: () => void): () => void {
  pendingAppActionListeners.add(listener);
  return () => {
    pendingAppActionListeners.delete(listener);
  };
}

// Auth-boundary clears run synchronously, before any consumer can read the slot.
// Keep the combined teardown on the global scope so a Fast Refresh module reload
// tears down the previous subscriptions instead of stacking listeners.
const AUTH_BOUNDARY_SUBSCRIPTIONS = Symbol.for('kilo.pendingAppAction.authBoundary');
const globals = globalThis as Partial<Record<symbol, () => void>>;
globals[AUTH_BOUNDARY_SUBSCRIPTIONS]?.();

const unsubscribeAuthEpoch = subscribeAuthEpochChange(() => {
  clearPendingAppAction();
});
const unsubscribeSignOut = subscribeSignOutActive(() => {
  if (isSignOutActive()) {
    clearPendingAppAction();
  }
});
const unsubscribeAuthenticatedOwner = subscribeAuthenticatedOwner(() => {
  const pending = pendingAppAction;
  if (pending === null) {
    return;
  }
  if (!syncPendingAppActionScope(pending.scope)) {
    clearPendingAppAction();
  }
});
globals[AUTH_BOUNDARY_SUBSCRIPTIONS] = () => {
  unsubscribeAuthEpoch();
  unsubscribeSignOut();
  unsubscribeAuthenticatedOwner();
};
