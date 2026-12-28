/**
 * Whether iOS data protection currently lets the app read the keychain.
 *
 * The credential items — the bearer tokens and the session hints — use a
 * `WHEN_UNLOCKED*` accessibility, so while the device is locked (or not yet
 * unlocked after a reboot) the keychain refuses each call with
 * `errSecInteractionNotAllowed`. A push, a background task or a resumed timer
 * can run JS in that state. A refused call there is not a defect and not an
 * unreadable session: the credential gates in `lib/auth/secure-store*` skip the
 * call, the telemetry does not file it, and the startup restore and the
 * encrypted database open wait for unlock.
 *
 * The widget and glanceable scope items are the exception: they are written
 * `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` (`lib/glanceable/widget-store`), so a
 * background push must reach them with the screen locked. `secure-store-gated`
 * attempts those calls instead of skipping them, and this state only separates
 * a refusal before the device's first unlock since boot from a real failure.
 *
 * Pure and native-free, so the suites that load the keychain helpers need no
 * native module. `protected-data-native.ts` feeds the iOS state in from the
 * app entry. Without a source (Android, tests) the data stays available.
 */

let available = true;
const waiters = new Set<() => void>();
const listeners = new Set<() => void>();
const changeListeners = new Set<(available: boolean) => void>();

/** Thrown instead of calling the keychain while protected data is unavailable. */
export class ProtectedDataUnavailableError extends Error {
  override readonly name = 'ProtectedDataUnavailableError';

  constructor() {
    super('Protected data is unavailable while the device is locked');
  }
}

export function isProtectedDataAvailable(): boolean {
  return available;
}

/** Throws {@link ProtectedDataUnavailableError} while the device is locked. */
export function assertProtectedDataAvailable(): void {
  if (!available) {
    throw new ProtectedDataUnavailableError();
  }
}

/** Calls `listener` when protected data comes back. A consumer that must re-read
 *  after an unlock subscribes here instead of awaiting a one-shot waiter: an
 *  unlock that lands after that consumer gave up is still observed. The listener
 *  hears only a change to available, never a repeated report. */
export function subscribeToProtectedDataAvailable(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Calls `listener` on every transition between locked and unlocked with the new
 * state. Unlike {@link subscribeToProtectedDataAvailable}, a lock is reported too,
 * so in-memory credentials can be dropped immediately.
 */
export function subscribeToProtectedDataChange(listener: (available: boolean) => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

/** Records the native state; a change to available releases every waiter and
 *  notifies every subscriber. */
export function setProtectedDataAvailable(next: boolean): void {
  const previous = available;
  const becameAvailable = next && !previous;
  available = next;
  if (next) {
    const released = [...waiters];
    waiters.clear();
    for (const release of released) {
      release();
    }
    if (becameAvailable) {
      // Snapshot first: a listener may unsubscribe (or subscribe) while it runs,
      // and the notification describes the set as it stood at the transition.
      const notified = [...listeners];
      for (const listener of notified) {
        listener();
      }
    }
  }
  if (next === previous) {
    return;
  }
  const changed = [...changeListeners];
  for (const listener of changed) {
    listener(next);
  }
}

/** Resolves at once while available, otherwise at the next unlock. */
export async function whenProtectedDataAvailable(): Promise<void> {
  if (available) {
    return;
  }
  await new Promise<void>(resolve => {
    waiters.add(resolve);
  });
}

/**
 * Resolves at the next unlock or after `deadlineMs`, whichever comes first.
 *
 * A caller that cannot wait for the unlock forever — a background request must
 * not outlive the app's own request budget — gets the same wake-up as
 * {@link whenProtectedDataAvailable}, but its waiter leaves the set when the
 * deadline wins instead of sitting there until the device happens to unlock.
 */
export async function whenProtectedDataAvailableWithin(deadlineMs: number): Promise<void> {
  if (available) {
    return;
  }
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const release = (): void => {
    clearTimeout(timer);
    waiters.delete(release);
    resolve(undefined);
  };
  const timer = setTimeout(release, deadlineMs);
  waiters.add(release);
  await promise;
}
