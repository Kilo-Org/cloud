/**
 * Canonical Kilo Pass provider status sets shared by billing, presentation,
 * subscription views, and data repair scripts.
 *
 * `KILO_PASS_ENDED_SUBSCRIPTION_STATUSES` is the single source for the ended
 * provider statuses described in `.specs/kilo-pass.md`: canceled, unpaid, and
 * incomplete_expired.
 */
export const KILO_PASS_ENDED_SUBSCRIPTION_STATUSES = [
  'canceled',
  'unpaid',
  'incomplete_expired',
] as const;

export type KiloPassEndedSubscriptionStatus =
  (typeof KILO_PASS_ENDED_SUBSCRIPTION_STATUSES)[number];

/**
 * The narrower terminal subset shown by Subscription Center and referral
 * views: unpaid stays non-terminal there.
 */
export const KILO_PASS_TERMINAL_SUBSCRIPTION_STATUSES = [
  'canceled',
  'incomplete_expired',
] as const satisfies readonly KiloPassEndedSubscriptionStatus[];

export type KiloPassTerminalSubscriptionStatus =
  (typeof KILO_PASS_TERMINAL_SUBSCRIPTION_STATUSES)[number];

export function isKiloPassSubscriptionEndedStatus(
  status: string
): status is KiloPassEndedSubscriptionStatus {
  return KILO_PASS_ENDED_SUBSCRIPTION_STATUSES.some(ended => ended === status);
}

export function isKiloPassSubscriptionTerminalStatus(
  status: string
): status is KiloPassTerminalSubscriptionStatus {
  return KILO_PASS_TERMINAL_SUBSCRIPTION_STATUSES.some(terminal => terminal === status);
}
