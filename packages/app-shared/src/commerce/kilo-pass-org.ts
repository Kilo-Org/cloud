/**
 * Canonical organization Kilo Pass contract shared by the database schema,
 * web API/admin validation, and mobile presentation.
 *
 * These values are persisted in database check constraints: keep the strings
 * and their ordering stable, and derive every consumer from this module.
 */

export const KiloPassOrgAgreementState = {
  PendingPayment: 'pending_payment',
  Active: 'active',
  CancelAtPeriodEnd: 'cancel_at_period_end',
  Ended: 'ended',
} as const;

export type KiloPassOrgAgreementState =
  (typeof KiloPassOrgAgreementState)[keyof typeof KiloPassOrgAgreementState];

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

export const KILO_PASS_ORG_AGREEMENT_STATES = [
  KiloPassOrgAgreementState.PendingPayment,
  KiloPassOrgAgreementState.Active,
  KiloPassOrgAgreementState.CancelAtPeriodEnd,
  KiloPassOrgAgreementState.Ended,
] as const satisfies readonly KiloPassOrgAgreementState[];

export const KILO_PASS_ORG_PROCESSING_CONDITIONS = [
  KiloPassOrgProcessingCondition.Ready,
  KiloPassOrgProcessingCondition.Manual,
  KiloPassOrgProcessingCondition.Blocked,
  KiloPassOrgProcessingCondition.Overallocated,
  KiloPassOrgProcessingCondition.Failed,
  KiloPassOrgProcessingCondition.SuspendedForReview,
] as const satisfies readonly KiloPassOrgProcessingCondition[];

export const KILO_PASS_ORG_SUMMARY_STATES = [
  'unavailable',
  KiloPassOrgAgreementState.PendingPayment,
  KiloPassOrgAgreementState.Active,
  KiloPassOrgAgreementState.CancelAtPeriodEnd,
  KiloPassOrgAgreementState.Ended,
  'blocked',
  'failed',
] as const;

export type KiloPassOrgSummaryState = (typeof KILO_PASS_ORG_SUMMARY_STATES)[number];
