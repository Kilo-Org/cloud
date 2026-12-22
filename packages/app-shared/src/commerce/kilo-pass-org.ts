/**
 * Canonical organization Kilo Pass agreement state and processing condition
 * values, types, and Zod schemas shared by the database, web, and mobile apps.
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

export const KILO_PASS_ORG_AGREEMENT_STATES = Object.values(
  KiloPassOrgAgreementState
) as unknown as readonly [KiloPassOrgAgreementState, ...KiloPassOrgAgreementState[]];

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

export const KILO_PASS_ORG_PROCESSING_CONDITIONS = Object.values(
  KiloPassOrgProcessingCondition
) as unknown as readonly [KiloPassOrgProcessingCondition, ...KiloPassOrgProcessingCondition[]];

export const KiloPassOrgProcessingConditionSchema = z.enum(KILO_PASS_ORG_PROCESSING_CONDITIONS);
