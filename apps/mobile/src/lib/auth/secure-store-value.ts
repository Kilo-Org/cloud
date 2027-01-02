import * as SecureStore from 'expo-secure-store';

import { assertProtectedDataAvailable, isProtectedDataAvailable } from '@/lib/protected-data';
import {
  reportSecureStoreFailure,
  type SecureStoreOperation,
} from '@/lib/telemetry/secure-store-events';

/**
 * The options a plain read accepts. Named here so the modules that build on
 * this read (the retrying credential read, the glanceable scope reads) need no
 * platform import of their own.
 */
export type SecureStoreReadOptions = SecureStore.SecureStoreOptions;

/**
 * The class the widget store's items are written with, for the callers that
 * reach the keychain through this module instead of the widget store: the two
 * account ids in `lib/auth/account-metadata-write`. Resolved per call, because
 * the constant is the native module's. Android declares none and has no such
 * class, and a module that does not answer leaves the platform's own default —
 * a hint written without the class is still a hint, so this never fails the
 * write over it.
 */
export function widgetStoreOptions(): SecureStoreReadOptions | undefined {
  try {
    // Optional on purpose: Android's module declares none of these constants, so
    // the runtime value can be absent even though the iOS type says otherwise.
    const constants = SecureStore as {
      readonly AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY?: number;
    };
    const accessible = constants.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY;
    return accessible === undefined ? undefined : { keychainAccessible: accessible };
  } catch {
    return undefined;
  }
}

/**
 * Forward `options` only when the caller supplied it. `expo-secure-store`
 * defaults the argument itself, and callers (and the tests that mock them)
 * match on the exact argument list, so a call that passed no options must stay
 * a one-argument call.
 */
function secureStoreOptionsArgs(options?: SecureStoreReadOptions): [] | [SecureStoreReadOptions] {
  return options === undefined ? [] : [options];
}

/**
 * One read of `key`; a rejection propagates to the caller, which owns how the
 * failure is surfaced.
 *
 * This is the single cross-platform entry point for a plain SecureStore read:
 * `expo-secure-store` exists on both iOS and Android, so no platform lacks the
 * capability and there is no per-platform storage branch to keep. The retrying
 * credential read in `lib/auth/secure-store-read` and the glanceable scope
 * reads in `lib/glanceable/scope` both build on it, so the approving surface
 * and the push sink can never read different storage.
 *
 * A rejection is NOT "nothing stored": this raw read stays throwing for the
 * bounded-retry credential read, where a failed read must reach the
 * restore-error surface instead of presenting the person as signed out. Any
 * caller for which an unreadable value is the same recoverable outcome as an
 * absent one uses {@link readStoredValueSafe} instead, so a keychain failure
 * cannot reject into it.
 *
 * Every helper here skips the keychain while the device is locked (see
 * `lib/protected-data`): the throwing ones reject with an unreported
 * `ProtectedDataUnavailableError`, the total ones return their failure value
 * without a report.
 */
export async function readStoredValue(
  key: string,
  options?: SecureStoreReadOptions
): Promise<string | null> {
  assertProtectedDataAvailable();
  const value = await SecureStore.getItemAsync(key, ...secureStoreOptionsArgs(options));
  return value;
}

/**
 * Total read: a failed read is reported at warning level and reads as
 * "nothing stored" instead of rejecting into the caller.
 *
 * Use this wherever absence and unreadability share one recoverable outcome
 * (a scope hint, a preference, a read-only cache lookup); the raw
 * {@link readStoredValue} is the exception reserved for the credential read,
 * which must tell the two apart. A read that feeds a read-modify-write uses
 * {@link readStoredValueForUpdate} instead — it keeps the two apart, because a
 * mutation that persisted a value derived from an unreadable record would
 * overwrite the record it could not read.
 */
export async function readStoredValueSafe(
  key: string,
  options?: SecureStoreReadOptions
): Promise<string | null> {
  if (!isProtectedDataAvailable()) {
    return null;
  }
  try {
    return await SecureStore.getItemAsync(key, ...secureStoreOptionsArgs(options));
  } catch (error) {
    reportSecureStoreFailure('read', error);
    return null;
  }
}

/**
 * The outcome of a read that feeds a read-modify-write. `'value'` carries the
 * stored string (`null` for nothing stored); `'unreadable'` means the read
 * failed (reported at warning level) or the device is locked.
 */
export type StoredValueRead =
  | { readonly status: 'value'; readonly value: string | null }
  | { readonly status: 'unreadable' };

/**
 * Read for a read-modify-write. Unlike {@link readStoredValueSafe}, this keeps
 * "nothing stored" (`'value'` with `null`) and "could not read" (`'unreadable'`)
 * apart, so a mutation can abort instead of persisting a record derived from a
 * value it never read — which would overwrite the stored record with one that
 * never contained its entries.
 */
export async function readStoredValueForUpdate(
  key: string,
  options?: SecureStoreReadOptions
): Promise<StoredValueRead> {
  if (!isProtectedDataAvailable()) {
    return { status: 'unreadable' };
  }
  try {
    const value = await SecureStore.getItemAsync(key, ...secureStoreOptionsArgs(options));
    return { status: 'value', value };
  } catch (error) {
    reportSecureStoreFailure('read', error);
    return { status: 'unreadable' };
  }
}

/**
 * Total write: a failed write is reported at warning level and returned as
 * `false` instead of rejecting into the caller.
 *
 * Use this where the in-memory value is authoritative or the caller has its
 * own recoverable fallback. Credential persistence deliberately keeps its
 * rejection — it must reach the sign-in error state — and reports through
 * {@link writeStoredValue} instead.
 */
export async function writeStoredValueSafe(
  key: string,
  value: string,
  options?: SecureStoreReadOptions
): Promise<boolean> {
  if (!isProtectedDataAvailable()) {
    return false;
  }
  try {
    await SecureStore.setItemAsync(key, value, ...secureStoreOptionsArgs(options));
    return true;
  } catch (error) {
    reportSecureStoreFailure('write', error);
    return false;
  }
}

/** Total delete: a failed delete is reported at warning level and returned as
 *  `false` instead of rejecting into the caller. */
export async function deleteStoredValueSafe(
  key: string,
  options?: SecureStoreReadOptions
): Promise<boolean> {
  if (!isProtectedDataAvailable()) {
    return false;
  }
  try {
    await SecureStore.deleteItemAsync(key, ...secureStoreOptionsArgs(options));
    return true;
  } catch (error) {
    reportSecureStoreFailure('delete', error);
    return false;
  }
}

/**
 * Write whose failure the caller must observe: the rejection is reported once
 * at warning level and then rethrown, so the caller can take the person to its
 * recoverable state (the sign-in persist error, the "couldn't save setting"
 * toast). Never use it for a fire-and-forget mirror — those call a `*Safe`
 * helper above.
 */
export async function writeStoredValue(
  key: string,
  value: string,
  options?: SecureStoreReadOptions
): Promise<void> {
  assertProtectedDataAvailable();
  try {
    await SecureStore.setItemAsync(key, value, ...secureStoreOptionsArgs(options));
  } catch (error) {
    reportSecureStoreFailure('write', error);
    throw error;
  }
}

/**
 * One delete attempt. A rejection propagates unreported: the caller owns both
 * the retry and the report, so a budget of four attempts files one event.
 */
async function deleteStoredValueOnce(key: string, options?: SecureStoreReadOptions): Promise<void> {
  assertProtectedDataAvailable();
  await SecureStore.deleteItemAsync(key, ...secureStoreOptionsArgs(options));
}

/** {@link writeStoredValue} for a delete: reported at warning level and still
 *  rejected, for callers that own the recoverable outcome. */
export async function deleteStoredValue(
  key: string,
  options?: SecureStoreReadOptions
): Promise<void> {
  try {
    await deleteStoredValueOnce(key, options);
  } catch (error) {
    reportSecureStoreFailure('delete', error);
    throw error;
  }
}

/** The value written into a pending-clear marker item. */
export const PENDING_CLEAR_MARKER_VALUE = '1';

// The retrying read's cadence in `lib/auth/secure-store-read`, so a refused
// delete or marker call backs off on the same schedule the credential read does.
export const RETRY_DELAYS_MS = [250, 500, 1000] as const;

export async function delayMs(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(() => {
    resolve(undefined);
  }, ms);
  await promise;
}

export type SecureStoreRetryResult<T> =
  | { readonly ok: true; readonly value: T; readonly retried: boolean }
  | { readonly ok: false; readonly error: unknown };

type SecureStoreRetryOptions<T> = {
  readonly operation: SecureStoreOperation;
  readonly attempt: () => Promise<T>;
  readonly shouldRetryValue?: (value: T) => boolean;
};

/**
 * Runs a SecureStore operation with the shared bounded retry policy: four
 * attempts with 250/500/1000 ms backoff. A locked device stops retrying at the
 * first refusal and returns the error unreported: the caller owns the locked
 * outcome. Otherwise the final refusal is reported once at warning level and
 * returned as failed, never multiplied into one event per attempt.
 */
export async function runSecureStoreWithRetry<T>(
  options: SecureStoreRetryOptions<T>
): Promise<SecureStoreRetryResult<T>> {
  let retried = false;
  for (const retryDelayMs of RETRY_DELAYS_MS) {
    try {
      // eslint-disable-next-line no-await-in-loop -- retry cadence: each attempt must settle before the next backoff
      const value = await options.attempt();
      if (!options.shouldRetryValue?.(value)) {
        return { ok: true, value, retried };
      }
      retried = true;
    } catch (error) {
      if (!isProtectedDataAvailable()) {
        return { ok: false, error };
      }
      retried = true;
    }
    // eslint-disable-next-line no-await-in-loop -- backoff between attempts
    await delayMs(retryDelayMs);
  }
  try {
    const value = await options.attempt();
    return { ok: true, value, retried };
  } catch (error) {
    if (!isProtectedDataAvailable()) {
      return { ok: false, error };
    }
    reportSecureStoreFailure(options.operation, error);
    return { ok: false, error };
  }
}

type MarkerAttempt<T> =
  | { readonly ok: true; readonly value: T; readonly retried: boolean }
  | { readonly ok: false };

/**
 * Runs one lock-accessible marker call with the same bounded retry the
 * stored-value helpers use. A locked device stops at the first refusal and is
 * left unreported: the caller owns the locked outcome and the retry after
 * unlock. Otherwise the last refusal is reported once and returned as failed.
 */
async function withMarkerRetry<T>(
  operation: SecureStoreOperation,
  attempt: () => Promise<T>
): Promise<MarkerAttempt<T>> {
  const result = await runSecureStoreWithRetry({ operation, attempt });
  return result.ok ? { ok: true, value: result.value, retried: result.retried } : { ok: false };
}

/** The outcome of reading a pending-clear marker. `retried` records whether a
 *  refusal delayed the answer past a backoff, because a later attempt is no
 *  longer guaranteed to predate a mutation that removed the marker. */
type PendingClearMarkerRead =
  | {
      readonly status: 'value';
      readonly value: string | null;
      readonly retried: boolean;
    }
  | { readonly status: 'unreadable' };

/**
 * Reads the lock-accessible pending-clear marker for a preference. The marker
 * is written with `widgetStoreOptions()`, so it stays reachable while the
 * device is locked after its first unlock; an unreadable marker stays distinct
 * from an absent one so load() can fail closed. A transient refusal is retried
 * on the same cadence as the stored value read and reported if all attempts
 * fail. The result records whether a retry delayed it past the first snapshot.
 */
export async function readPendingClearMarker(key: string): Promise<PendingClearMarkerRead> {
  const result = await withMarkerRetry('read', () =>
    SecureStore.getItemAsync(key, ...secureStoreOptionsArgs(widgetStoreOptions()))
  );
  return result.ok
    ? { status: 'value', value: result.value ?? null, retried: result.retried }
    : { status: 'unreadable' };
}

/** Writes the lock-accessible pending-clear marker with bounded retry.
 *  Returns whether it landed and reports a refusal that outlasts the budget. */
export async function writePendingClearMarker(
  key: string,
  value: string = PENDING_CLEAR_MARKER_VALUE
): Promise<boolean> {
  const result = await withMarkerRetry('write', () =>
    SecureStore.setItemAsync(key, value, ...secureStoreOptionsArgs(widgetStoreOptions()))
  );
  return result.ok;
}

/** Deletes the lock-accessible pending-clear marker with bounded retry.
 *  Returns whether it landed and reports a refusal that outlasts the budget. */
export async function deletePendingClearMarker(key: string): Promise<boolean> {
  const result = await withMarkerRetry('delete', () =>
    SecureStore.deleteItemAsync(key, ...secureStoreOptionsArgs(widgetStoreOptions()))
  );
  return result.ok;
}

/**
 * Delete with the bounded retry a keychain that refuses transiently needs: a
 * clear that gave up after one attempt leaves the removed value on the device
 * until the next launch, so four attempts run 250/500/1000 ms apart.
 *
 * One report, after the last attempt: reporting per attempt would multiply one
 * failure into four events. A locked device refuses every attempt and is not a
 * defect, so it rethrows at once, unreported — the same branch as the retrying
 * read.
 */
export async function deleteStoredValueWithRetry(key: string): Promise<void> {
  const result = await runSecureStoreWithRetry({
    operation: 'delete',
    attempt: () => deleteStoredValueOnce(key),
  });
  if (!result.ok) {
    throw result.error;
  }
}
