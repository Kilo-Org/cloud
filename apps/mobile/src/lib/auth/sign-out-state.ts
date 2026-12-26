// The one "an auth transition is in progress" flag for the whole app. Set
// synchronously when sign-out or sign-in starts (before any await) and cleared
// only after a sign-in's credential publication succeeds. Every auth-transition
// consumer reads this single flag, so a new sign-out path cannot set one
// duplicate and forget another.
//
// This module stays dependency-free so pure-logic and telemetry-adjacent
// consumers can read the window without pulling in SecureStore or React.
//   - the auth context's `isSigningOut`, subscribed through
//     `useSyncExternalStore`, which stops the cache mount from resubscribing;
//   - the credential refresh/store, request-token, session-ingest, glanceable,
//     blocked-account, and organization-selection fences.

let signOutActive = false;
// True only while an auth transition that owns the analytics flush-and-discard
// (sign-out or a sign-in's account boundary) is running. A settled signed-out
// launch keeps the fence active but clears this flag, so consumers that only
// avoid racing that flush still tear down persisted telemetry when signed out.
let signOutTeardownActive = false;
const listeners = new Set<() => void>();

/** True while sign-out teardown is in progress or the user is signed out. */
export function isSignOutActive(): boolean {
  return signOutActive;
}

/** True while a sign-out or sign-in transition owns the telemetry teardown. */
export function isSignOutTeardownActive(): boolean {
  return signOutTeardownActive;
}

/** Marks the transition's flush-then-discard telemetry teardown as active or settled. */
export function setSignOutTeardownActive(active: boolean): void {
  signOutTeardownActive = active;
}

/** Marks sign-out as active or cleared, and notifies React subscribers. */
export function setSignOutActive(active: boolean): void {
  if (!active) {
    signOutTeardownActive = false;
  }
  if (signOutActive === active) {
    return;
  }
  signOutActive = active;
  for (const listener of listeners) {
    listener();
  }
}

/** `useSyncExternalStore` subscribe for {@link isSignOutActive}. */
export function subscribeSignOutActive(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Listener count for tests asserting a one-shot run left no subscription behind. */
export function _signOutActiveListenerCountForTests(): number {
  return listeners.size;
}
