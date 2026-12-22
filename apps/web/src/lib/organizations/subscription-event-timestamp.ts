const stateTimestamps = new WeakMap<object, number>();

/**
 * Attach the provider call timestamp to a subscription snapshot that is about
 * to be recorded eagerly. Keeping it beside the snapshot preserves the
 * existing `handleSubscriptionEvent(subscription, idempotencyKey)` call shape
 * while still ordering the eager record by when the provider returned it.
 */
export function recordSubscriptionStateTimestamp(subscription: object, timestamp: number): void {
  stateTimestamps.set(subscription, timestamp);
}

export function takeSubscriptionStateTimestamp(subscription: object): number | undefined {
  const timestamp = stateTimestamps.get(subscription);
  if (timestamp !== undefined) {
    stateTimestamps.delete(subscription);
  }
  return timestamp;
}
