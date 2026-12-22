import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  KILO_PASS_ORG_AGREEMENT_STATES,
  KILO_PASS_ORG_PROCESSING_CONDITIONS,
  KiloPassOrgAgreementState,
  KiloPassOrgProcessingCondition,
  type KiloPassOrgAgreementState as KiloPassOrgAgreementStateValue,
  type KiloPassOrgProcessingCondition as KiloPassOrgProcessingConditionValue,
} from './kilo-pass-org';

describe('Organization Kilo Pass contract', () => {
  it('keeps canonical agreement states and derived tuples in sync', () => {
    expect(KILO_PASS_ORG_AGREEMENT_STATES).toEqual([
      'pending_payment',
      'active',
      'cancel_at_period_end',
      'ended',
    ]);
    expect(Object.values(KiloPassOrgAgreementState)).toEqual([...KILO_PASS_ORG_AGREEMENT_STATES]);
    expectTypeOf<KiloPassOrgAgreementStateValue>().toEqualTypeOf<
      (typeof KILO_PASS_ORG_AGREEMENT_STATES)[number]
    >();
  });

  it('keeps canonical processing conditions and derived tuples in sync', () => {
    expect(KILO_PASS_ORG_PROCESSING_CONDITIONS).toEqual([
      'ready',
      'manual',
      'blocked',
      'overallocated',
      'failed',
      'suspended_for_review',
    ]);
    expect(Object.values(KiloPassOrgProcessingCondition)).toEqual([
      ...KILO_PASS_ORG_PROCESSING_CONDITIONS,
    ]);
    expectTypeOf<KiloPassOrgProcessingConditionValue>().toEqualTypeOf<
      (typeof KILO_PASS_ORG_PROCESSING_CONDITIONS)[number]
    >();
  });
});
