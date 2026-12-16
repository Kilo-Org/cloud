import {
  findKiloUserPepper,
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
export async function readKiloUserPepper(
  connectionString: string,
  userId: string
): Promise<KiloUserPepperResult | null | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await findKiloUserPepper(connectionString, userId);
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
