// The one active UTS account id for the whole app. Written only at the auth
// account boundaries (restore, sign-in preparation, sign-in publish, sign-out)
// and read by React through `useSyncExternalStore` as well as by non-React
// modules such as the SSH session store and server runtime.
//
// This module stays dependency-free so pure-logic and SSH modules can read the
// active account without pulling in React, SecureStore, or Expo native modules.

let activeAccountUserId: string | null = null;
const listeners = new Set<() => void>();

function normalizeUserId(userId: string | null | undefined): string | null {
  if (userId == null) {
    return null;
  }
  const trimmed = userId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Returns the currently signed-in account id, or `null` when signed out. */
export function getActiveAccountUserId(): string | null {
  return activeAccountUserId;
}

/** Updates the active account id, notifying subscribers only when it changes. */
export function setActiveAccountUserId(userId: string | null | undefined): void {
  const normalized = normalizeUserId(userId);
  if (activeAccountUserId === normalized) {
    return;
  }
  activeAccountUserId = normalized;
  for (const listener of listeners) {
    listener();
  }
}

/** `useSyncExternalStore` subscribe for {@link getActiveAccountUserId}. */
export function subscribeActiveAccountUserId(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
