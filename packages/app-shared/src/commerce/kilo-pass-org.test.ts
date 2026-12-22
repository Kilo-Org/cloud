import { describe, expect, it } from 'vitest';

import {
  KILO_PASS_ORG_AGREEMENT_STATES,
  KILO_PASS_ORG_PROCESSING_CONDITIONS,
  KiloPassOrgAgreementState,
  KiloPassOrgAgreementStateSchema,
  KiloPassOrgProcessingCondition,
  KiloPassOrgProcessingConditionSchema,
} from './kilo-pass-org';

describe('organization Kilo Pass commerce enums', () => {
  it('keeps the canonical agreement state values stable', () => {
    expect(KILO_PASS_ORG_AGREEMENT_STATES).toEqual([
      'pending_payment',
      'active',
      'cancel_at_period_end',
      'ended',
    ]);
    expect(KiloPassOrgAgreementState).toEqual({
      PendingPayment: 'pending_payment',
      Active: 'active',
      CancelAtPeriodEnd: 'cancel_at_period_end',
      Ended: 'ended',
    });
    for (const value of KILO_PASS_ORG_AGREEMENT_STATES) {
      expect(KiloPassOrgAgreementStateSchema.parse(value)).toBe(value);
    }
    expect(KiloPassOrgAgreementStateSchema.safeParse('blocked').success).toBe(false);
  });

  it('keeps the canonical processing condition values stable', () => {
    expect(KILO_PASS_ORG_PROCESSING_CONDITIONS).toEqual([
      'ready',
      'manual',
      'blocked',
      'overallocated',
      'failed',
      'suspended_for_review',
    ]);
    expect(KiloPassOrgProcessingCondition).toEqual({
      Ready: 'ready',
      Manual: 'manual',
      Blocked: 'blocked',
      Overallocated: 'overallocated',
      Failed: 'failed',
      SuspendedForReview: 'suspended_for_review',
    });
    for (const value of KILO_PASS_ORG_PROCESSING_CONDITIONS) {
      expect(KiloPassOrgProcessingConditionSchema.parse(value)).toBe(value);
    }
    expect(KiloPassOrgProcessingConditionSchema.safeParse('unknown').success).toBe(false);
  });
});
