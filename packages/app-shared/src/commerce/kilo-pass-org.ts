/**
 * Canonical Kilo Pass for Organizations agreement-state and processing-condition
 * vocabularies. Runtime-neutral so the database schema, web routers/admin
 * schemas, and mobile mapper all consume the same persisted values.
 */
import * as z from 'zod';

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

export const KiloPassOrgAgreementStateSchema = z.enum(KILO_PASS_ORG_AGREEMENT_STATES);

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

export const KiloPassOrgProcessingConditionSchema = z.enum(KILO_PASS_ORG_PROCESSING_CONDITIONS);
