import { describe, expect, it } from 'vitest';

import {
  KILO_PASS_ORG_AGREEMENT_STATES,
  KILO_PASS_ORG_PROCESSING_CONDITIONS,
  KiloPassOrgAgreementState,
  KiloPassOrgAgreementStateSchema,
  KiloPassOrgProcessingCondition,
  KiloPassOrgProcessingConditionSchema,
} from './kilo-pass-org';

describe('Kilo Pass org commerce contract', () => {
  it('keeps agreement state constants and the shared Zod schema in lockstep', () => {
    expect(KiloPassOrgAgreementState).toEqual({
      PendingPayment: 'pending_payment',
      Active: 'active',
      CancelAtPeriodEnd: 'cancel_at_period_end',
      Ended: 'ended',
    });
    expect(KILO_PASS_ORG_AGREEMENT_STATES).toEqual(Object.values(KiloPassOrgAgreementState));
    expect(KiloPassOrgAgreementStateSchema.options).toEqual([...KILO_PASS_ORG_AGREEMENT_STATES]);
    for (const state of KILO_PASS_ORG_AGREEMENT_STATES) {
      expect(KiloPassOrgAgreementStateSchema.safeParse(state).success).toBe(true);
    }
    expect(KiloPassOrgAgreementStateSchema.safeParse('archived').success).toBe(false);
  });

  it('keeps processing condition constants and the shared Zod schema in lockstep', () => {
    expect(KiloPassOrgProcessingCondition).toEqual({
      Ready: 'ready',
      Manual: 'manual',
      Blocked: 'blocked',
      Overallocated: 'overallocated',
      Failed: 'failed',
      SuspendedForReview: 'suspended_for_review',
    });
    expect(KILO_PASS_ORG_PROCESSING_CONDITIONS).toEqual(
      Object.values(KiloPassOrgProcessingCondition)
    );
    expect(KiloPassOrgProcessingConditionSchema.options).toEqual([
      ...KILO_PASS_ORG_PROCESSING_CONDITIONS,
    ]);
    for (const condition of KILO_PASS_ORG_PROCESSING_CONDITIONS) {
      expect(KiloPassOrgProcessingConditionSchema.safeParse(condition).success).toBe(true);
    }
    expect(KiloPassOrgProcessingConditionSchema.safeParse('unknown').success).toBe(false);
  });
});
