/**
 * Canonical Organization Kilo Pass agreement states.
 *
 * The runtime object is the source of truth for persisted and wire values;
 * tuples below are derived for Zod enums and validators.
 */
export const KiloPassOrgAgreementState = {
  PendingPayment: 'pending_payment',
  Active: 'active',
  CancelAtPeriodEnd: 'cancel_at_period_end',
  Ended: 'ended',
} as const;

export type KiloPassOrgAgreementState =
  (typeof KiloPassOrgAgreementState)[keyof typeof KiloPassOrgAgreementState];

export const KILO_PASS_ORG_AGREEMENT_STATES = [
  KiloPassOrgAgreementState.PendingPayment,
  KiloPassOrgAgreementState.Active,
  KiloPassOrgAgreementState.CancelAtPeriodEnd,
  KiloPassOrgAgreementState.Ended,
] as const;

/** Organization Kilo Pass agreement states that represent a live agreement. */
export const KILO_PASS_ORG_LIVE_AGREEMENT_STATES = [
  KiloPassOrgAgreementState.Active,
  KiloPassOrgAgreementState.CancelAtPeriodEnd,
] as const;
export type KiloPassOrgLiveAgreementState = (typeof KILO_PASS_ORG_LIVE_AGREEMENT_STATES)[number];

export function isKiloPassOrgLiveAgreementState(
  state: string
): state is KiloPassOrgLiveAgreementState {
  return (KILO_PASS_ORG_LIVE_AGREEMENT_STATES as readonly string[]).includes(state);
}

export const KiloPassOrgProcessingCondition = {
  Ready: 'ready',
  Manual: 'manual',
  Blocked: 'blocked',
  Overallocated: 'overallocated',
  Failed: 'failed',
  SuspendedForReview: 'suspended_for_review',
} as const;

export type KiloPassOrgProcessingCondition =
  (typeof KiloPassOrgProcessingCondition)[keyof typeof KiloPassOrgProcessingCondition];

export const KILO_PASS_ORG_PROCESSING_CONDITIONS = [
  KiloPassOrgProcessingCondition.Ready,
  KiloPassOrgProcessingCondition.Manual,
  KiloPassOrgProcessingCondition.Blocked,
  KiloPassOrgProcessingCondition.Overallocated,
  KiloPassOrgProcessingCondition.Failed,
  KiloPassOrgProcessingCondition.SuspendedForReview,
] as const;

/** Canonical Organization Kilo Pass bonus states. */
export const KiloPassOrgBonusState = {
  Locked: 'locked',
  Unlocked: 'unlocked',
  UpfrontGranted: 'upfront_granted',
  Expired: 'expired',
  Missed: 'missed',
} as const;

export type KiloPassOrgBonusState =
  (typeof KiloPassOrgBonusState)[keyof typeof KiloPassOrgBonusState];

export const KILO_PASS_ORG_BONUS_STATES = [
  KiloPassOrgBonusState.Locked,
  KiloPassOrgBonusState.Unlocked,
  KiloPassOrgBonusState.UpfrontGranted,
  KiloPassOrgBonusState.Expired,
  KiloPassOrgBonusState.Missed,
] as const;

/** Bonus states that represent earned or already-granted bonus Credits. */
export const KILO_PASS_ORG_POSITIVE_BONUS_STATES = [
  KiloPassOrgBonusState.Unlocked,
  KiloPassOrgBonusState.UpfrontGranted,
] as const;

export function isKiloPassOrgPositiveBonusState(
  state: KiloPassOrgBonusState
): state is (typeof KILO_PASS_ORG_POSITIVE_BONUS_STATES)[number] {
  return (KILO_PASS_ORG_POSITIVE_BONUS_STATES as readonly KiloPassOrgBonusState[]).includes(state);
}
