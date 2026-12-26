/**
 * Canonical Organization Kilo Pass summary/detail states for API and UI clients.
 */
export const KiloPassOrgState = {
  Unavailable: 'unavailable',
  PendingPayment: 'pending_payment',
  Active: 'active',
  CancelAtPeriodEnd: 'cancel_at_period_end',
  Ended: 'ended',
  Blocked: 'blocked',
  Failed: 'failed',
} as const;

export type KiloPassOrgState = (typeof KiloPassOrgState)[keyof typeof KiloPassOrgState];

export const KILO_PASS_ORG_STATES = [
  KiloPassOrgState.Unavailable,
  KiloPassOrgState.PendingPayment,
  KiloPassOrgState.Active,
  KiloPassOrgState.CancelAtPeriodEnd,
  KiloPassOrgState.Ended,
  KiloPassOrgState.Blocked,
  KiloPassOrgState.Failed,
] as const;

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

/** UI-facing attention condition kinds derived from processing conditions. */
export type KiloPassOrgConditionKind =
  | 'manual'
  | 'blocked'
  | 'overallocated'
  | 'failed'
  | 'payment_review';

const KILO_PASS_ORG_CONDITION_KIND_BY_PROCESSING_CONDITION = {
  [KiloPassOrgProcessingCondition.Ready]: null,
  [KiloPassOrgProcessingCondition.Manual]: 'manual',
  [KiloPassOrgProcessingCondition.Blocked]: 'blocked',
  [KiloPassOrgProcessingCondition.Overallocated]: 'overallocated',
  [KiloPassOrgProcessingCondition.Failed]: 'failed',
  [KiloPassOrgProcessingCondition.SuspendedForReview]: 'payment_review',
} as const satisfies Record<KiloPassOrgProcessingCondition, KiloPassOrgConditionKind | null>;

/**
 * Classifies a processing condition into the attention state clients render, or
 * null when no attention condition applies. Client copy stays localized.
 */
export function getKiloPassOrgConditionKind(
  condition: KiloPassOrgProcessingCondition
): KiloPassOrgConditionKind | null {
  return KILO_PASS_ORG_CONDITION_KIND_BY_PROCESSING_CONDITION[condition] ?? null;
}

/**
 * Canonical Organization Kilo Pass bonus states.
 *
 * These are computed API/service/UI contract values, not persisted in PostgreSQL.
 */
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
