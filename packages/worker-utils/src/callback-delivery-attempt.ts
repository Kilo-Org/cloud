/**
 * Delivery counters a callback sender adds to every attempt of a callback it
 * may redeliver. They let the receiver tell a refusal that still has attempts
 * left from the sender's last attempt, without the receiver hard-coding the
 * sender's retry policy.
 *
 * `attempt` is 1-based and includes the first delivery. `limit` is the sender's
 * configured maximum, so `attempt >= limit` means no redelivery follows.
 */
export const CALLBACK_DELIVERY_ATTEMPT_HEADER = 'x-kilo-callback-delivery-attempt';
export const CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER = 'x-kilo-callback-delivery-attempt-limit';

export type CallbackDeliveryAttempt = {
  attempt: number;
  limit: number;
  /** The sender will not redeliver this callback after this attempt. */
  last: boolean;
};

type ReadableHeaders = {
  get(name: string): string | null;
};

function readPositiveInteger(value: string | null): number | null {
  if (value === null || !/^[1-9][0-9]{0,8}$/.test(value)) return null;
  return Number(value);
}

/**
 * Reads the sender's counters. An absent, malformed or inconsistent pair is
 * null, so a receiver keeps its retryable behaviour rather than treating an
 * unreadable counter as the last attempt.
 */
export function readCallbackDeliveryAttempt(
  headers: ReadableHeaders
): CallbackDeliveryAttempt | null {
  const attempt = readPositiveInteger(headers.get(CALLBACK_DELIVERY_ATTEMPT_HEADER));
  const limit = readPositiveInteger(headers.get(CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER));
  if (attempt === null || limit === null || attempt > limit) return null;
  return { attempt, limit, last: attempt >= limit };
}
