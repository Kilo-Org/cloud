/**
 * The in-app Live Activity switch and the notification permission, as values
 * the sinks can read synchronously.
 *
 * `use-live-activity-preference` owns the SecureStore round trip and pushes
 * every switch change here; `lib/notifications` pushes the permission. This
 * module holds only the current answers, and imports nothing, so the sink's
 * test graph stays free of React Native.
 */

let enabled = true;
// The switch value each subscriber last observed: its own snapshot at
// subscribe time, then the last confirmed value it was told about. A silent
// fail-closed update leaves these at the observed values so a later confirmed
// value always reconciles a subscriber that attached while the switch was held
// closed, even when it matches the pre-silent value.
const listeners = new Map<() => void, boolean>();

/**
 * Starting a Live Activity raises iOS's own "Allow Live Activities?" prompt.
 * The surface waits for the user's notification opt-in, so that prompt never
 * appears before the user asked for notifications. Unknown until the first
 * read lands, which counts as not granted.
 */
let notificationsGranted = false;
const permissionListeners = new Set<() => void>();

/** Defaults to on, which is what the app does before the disk read lands. */
export function getLiveActivityEnabled(): boolean {
  return enabled;
}

/**
 * The switch and the notification permission own the iOS push-to-start
 * subscription. While either is off, that token must never reach the server:
 * `endImmediate` clears the activity, but a live subscription would still let a
 * remote start reopen the surface, and a remote start raises the same prompt.
 */
export function canRegisterActivityTokenKind(kind: string): boolean {
  return kind !== 'ios_push_to_start' || (enabled && notificationsGranted);
}

export function getNotificationPermissionGranted(): boolean {
  return notificationsGranted;
}

export function setNotificationPermissionGrantedValue(next: boolean): void {
  if (next === notificationsGranted) {
    return;
  }
  notificationsGranted = next;
  for (const listener of permissionListeners) {
    listener();
  }
}

export function subscribeNotificationPermissionGranted(listener: () => void): () => void {
  permissionListeners.add(listener);
  return () => {
    permissionListeners.delete(listener);
  };
}

export function setLiveActivityEnabledValue(next: boolean, options?: { notify?: boolean }): void {
  enabled = next;
  if (options?.notify === false) {
    return;
  }
  for (const [listener, observed] of listeners) {
    if (next !== observed) {
      listeners.set(listener, next);
      listener();
    }
  }
}

export function subscribeLiveActivityEnabled(listener: () => void): () => void {
  listeners.set(listener, enabled);
  return () => {
    listeners.delete(listener);
  };
}

/** Test-only: restore the shipped defaults between cases. */
export function _resetLiveActivitySwitchForTests(): void {
  enabled = true;
  listeners.clear();
  notificationsGranted = false;
  permissionListeners.clear();
}
