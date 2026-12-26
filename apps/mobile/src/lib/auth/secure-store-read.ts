import {
  readStoredValue,
  runSecureStoreWithRetry,
  type SecureStoreReadOptions,
} from '@/lib/auth/secure-store-value';
import { E2E_SECURE_STORE_FAULT_MS } from '@/lib/config';
import { E2eInjectedFaultError } from '@/lib/telemetry/e2e-fault';

/**
 * Bounded retry for a stored credential read.
 *
 * A keychain/keystore read can reject transiently — the device just rebooted
 * and the keystore is not unlocked yet, or the platform service is momentarily
 * unavailable. Bootstrap must never read that rejection as "no stored
 * session": doing so presents a signed-in person with the login screen while
 * their credentials are still on the device. Only a rejection is retried by
 * `readStoredValueWithRetry`; a `null` resolution is a real answer (nothing
 * stored) and returns immediately.
 */

// Bundle-time E2E fault hook, the same precedent as `E2E_LATENCY_*` in
// lib/config: while the window is open, every read through this helper
// rejects, which is what makes the session-restore failure states provable on
// a live build. Env-gated, so the constant is 0 and this is inert in
// production. The rejection is an `E2eInjectedFaultError`, which the Sentry
// `beforeSend` gate drops so a harness fault is never filed as a product issue.
const moduleLoadTime = Date.now();

function isFaultWindowOpen(): boolean {
  return E2E_SECURE_STORE_FAULT_MS > 0 && Date.now() - moduleLoadTime < E2E_SECURE_STORE_FAULT_MS;
}

/** One attempt: the handed-over read if there is one, otherwise a fresh one. */
async function readOnce(
  key: string,
  options: SecureStoreReadOptions | undefined,
  firstAttempt: Promise<string | null> | undefined
): Promise<string | null> {
  if (isFaultWindowOpen()) {
    // No key in the message: the exhausted-read report attaches this error, and
    // the report must carry no key material, like the real store's error.
    throw new E2eInjectedFaultError('E2E secure-store fault window is open: read rejected');
  }
  const value = await (firstAttempt ?? readStoredValue(key, options));
  return value;
}

/**
 * Reads `key`, retrying only a rejected read up to three more times with
 * 250/500/1000 ms backoff before rethrowing the last error.
 *
 * `firstAttempt` lets a caller hand over a read that is already in flight
 * (the module-scope preload promises in auth-context), so a healthy cold start
 * costs exactly the reads it costs today; retries always issue a fresh read.
 */
export async function readStoredValueWithRetry(
  key: string,
  options?: SecureStoreReadOptions,
  firstAttempt?: Promise<string | null>
): Promise<string | null> {
  let pending = firstAttempt;
  const result = await runSecureStoreWithRetry({
    operation: 'read',
    attempt: () => {
      const handedOver = pending;
      pending = undefined;
      return readOnce(key, options, handedOver);
    },
  });
  if (!result.ok) {
    throw result.error;
  }
  return result.value;
}
