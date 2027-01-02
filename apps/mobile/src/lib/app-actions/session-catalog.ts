import { trackDeviceClear } from '@/lib/auth/device-clear-gate';
import { captureTelemetry } from '@/lib/telemetry/error-sink';

import {
  clearNativeSessionCatalog,
  setNativeSessionCatalogLock,
  setNativeSessionCatalogVisible,
} from './native-bridge';

/**
 * Clear the App Intents catalog. A rejection is reported under the catalog's
 * subsystem and rethrown, so the account boundary can refuse to publish the
 * next account over titles that were never cleared.
 *
 * The clear is idempotent — it drops the whole stored list — so the account
 * boundary and the signed-out-launch re-clear never have to coordinate, and a
 * failed clear is retried by the next boundary or by the next sync, which
 * re-publishes the current account's titles.
 */
export async function clearSessionCatalog(): Promise<void> {
  try {
    await clearNativeSessionCatalog();
  } catch (error) {
    captureTelemetry({
      error,
      level: 'warning',
      tags: { 'error.subsystem': 'app-intent-catalog', 'error.operation': 'clear' },
    });
    throw error;
  }
}

/**
 * Clear the App Intents catalog on a best-effort boundary. The rejection is
 * already reported by {@link clearSessionCatalog}; it is swallowed here so a
 * signed-out launch can continue past it. The clear is registered with the
 * device-clear gate so a writer of the catalog waits for it to settle before
 * publishing the next account's titles.
 */
export async function clearSessionCatalogBestEffort(): Promise<void> {
  try {
    await trackDeviceClear(clearSessionCatalog());
  } catch {
    // Reported already; the next boundary retries the idempotent clear.
  }
}

/**
 * Fire the lock's terms for the entity catalog without awaiting.
 *
 * The native store keeps the instant the app leaves the foreground, so the
 * App Intents queries stop answering once the lock's interval has passed —
 * even though the app is backgrounded and no JavaScript runs. The push is
 * idempotent, and a failed one is retried by the next state change of the
 * lock's own switch.
 */
export function setSessionCatalogLockBestEffort(enabled: boolean, intervalMs: number): void {
  void reportBestEffort('lock', () => {
    setNativeSessionCatalogLock(enabled, intervalMs);
  });
}

/**
 * Fire the catalog's visibility without awaiting.
 *
 * `false` keeps every stored title out of the App Intents answers; `true` lets
 * them through. The store starts closed on each launch, so a failed push can
 * only withhold, never expose: the next status change repeats it.
 */
export function setSessionCatalogVisibleBestEffort(visible: boolean): void {
  void reportBestEffort('visibility', () => {
    setNativeSessionCatalogVisible(visible);
  });
}

/** Runs one catalog call, reporting a rejection under the catalog's subsystem. */
async function reportBestEffort(
  operation: 'lock' | 'visibility',
  run: () => void | Promise<void>
): Promise<void> {
  try {
    await run();
  } catch (error) {
    captureTelemetry({
      error,
      level: 'warning',
      tags: { 'error.subsystem': 'app-intent-catalog', 'error.operation': operation },
    });
  }
}
