import {
  findKiloUserPepper,
  queryKiloUserPepperWithDeviceSession,
  type KiloUserAuthWithDeviceSessionResult,
  type KiloUserPepperResult,
} from '@kilocode/worker-utils/kilo-token-auth';

import {
  dbFailureFields,
  isRetryableTransportFailure,
  reportDbFailureOnce,
} from '../util/db-failure';

/**
 * Bearer verification reads the account row before every authenticated request. A
 * terminated backend connection fails that read once, and the next attempt opens a fresh pool
 * and connection, so one repeat absorbs the fault instead of answering a valid credential with
 * a 503. A connect timeout is not repeated: it already spent the pool's whole connection budget.
 * The cost is at most one more round-trip when the fault occurs; the alternative costs the
 * client its whole backoff.
 */
const USER_PEPPER_READ_ATTEMPTS = 2;

/**
 * The account row a bearer is verified against. The read is idempotent, so a retryable transport
 * fault is repeated once; an invalid, blocked or stale-pepper answer is returned unchanged.
 */
export function readKiloUserPepper(
  connectionString: string,
  userId: string
): Promise<KiloUserPepperResult | null | undefined> {
  return readAccountRow(() => findKiloUserPepper(connectionString, userId));
}

/**
 * The account row and the device session's live state in one query, so a device bearer costs
 * one connection. It shares the account read's repeat and its `kilo_user_pepper_read` label.
 * The unscrubbed query is used so the repeat can classify the driver error; it is reported
 * only through `reportDbFailureOnce`, which logs fixed fields.
 */
export function readKiloUserAuthWithDeviceSession(
  connectionString: string,
  userId: string,
  deviceSessionId: string
): Promise<KiloUserAuthWithDeviceSessionResult | null | undefined> {
  return readAccountRow(() =>
    queryKiloUserPepperWithDeviceSession(connectionString, userId, deviceSessionId)
  );
}

async function readAccountRow<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      if (attempt < USER_PEPPER_READ_ATTEMPTS && isRetryableTransportFailure(error)) {
        console.warn({
          event: 'db_operation_retry',
          attempt,
          ...dbFailureFields('kilo_user_pepper_read', error),
        });
        continue;
      }
      reportDbFailureOnce('kilo_user_pepper_read', error, { attempt });
      throw error;
    }
  }
}
