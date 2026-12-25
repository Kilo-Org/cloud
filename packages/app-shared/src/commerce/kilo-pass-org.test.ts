import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  KILO_PASS_ORG_AGREEMENT_STATES,
  KILO_PASS_ORG_BONUS_STATES,
  KILO_PASS_ORG_LIVE_AGREEMENT_STATES,
  KILO_PASS_ORG_POSITIVE_BONUS_STATES,
  KILO_PASS_ORG_PROCESSING_CONDITIONS,
  KiloPassOrgAgreementState,
  KiloPassOrgBonusState,
  KiloPassOrgProcessingCondition,
  isKiloPassOrgLiveAgreementState,
  isKiloPassOrgPositiveBonusState,
  type KiloPassOrgAgreementState as KiloPassOrgAgreementStateValue,
  type KiloPassOrgBonusState as KiloPassOrgBonusStateValue,
  type KiloPassOrgLiveAgreementState,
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

  it('derives live agreement states from the canonical states', () => {
    expect(KILO_PASS_ORG_LIVE_AGREEMENT_STATES).toEqual([
      KiloPassOrgAgreementState.Active,
      KiloPassOrgAgreementState.CancelAtPeriodEnd,
    ]);
    expect(KILO_PASS_ORG_LIVE_AGREEMENT_STATES).not.toContain(
      KiloPassOrgAgreementState.PendingPayment
    );
    expect(KILO_PASS_ORG_LIVE_AGREEMENT_STATES).not.toContain(KiloPassOrgAgreementState.Ended);
    expect(isKiloPassOrgLiveAgreementState('active')).toBe(true);
    expect(isKiloPassOrgLiveAgreementState('cancel_at_period_end')).toBe(true);
    expect(isKiloPassOrgLiveAgreementState('pending_payment')).toBe(false);
    expect(isKiloPassOrgLiveAgreementState('ended')).toBe(false);
    expect(isKiloPassOrgLiveAgreementState('unknown-state')).toBe(false);
    expectTypeOf<KiloPassOrgLiveAgreementState>().toEqualTypeOf<
      typeof KiloPassOrgAgreementState.Active | typeof KiloPassOrgAgreementState.CancelAtPeriodEnd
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

  it('keeps canonical bonus states and derived tuples in sync', () => {
    expect(KILO_PASS_ORG_BONUS_STATES).toEqual([
      'locked',
      'unlocked',
      'upfront_granted',
      'expired',
      'missed',
    ]);
    expect(Object.values(KiloPassOrgBonusState)).toEqual([...KILO_PASS_ORG_BONUS_STATES]);
    expect(KILO_PASS_ORG_POSITIVE_BONUS_STATES).toEqual(['unlocked', 'upfront_granted']);
    expectTypeOf<KiloPassOrgBonusStateValue>().toEqualTypeOf<
      (typeof KILO_PASS_ORG_BONUS_STATES)[number]
    >();
  });

  it('classifies positive bonus states from the canonical contract', () => {
    expect(isKiloPassOrgPositiveBonusState(KiloPassOrgBonusState.Unlocked)).toBe(true);
    expect(isKiloPassOrgPositiveBonusState(KiloPassOrgBonusState.UpfrontGranted)).toBe(true);
    expect(isKiloPassOrgPositiveBonusState(KiloPassOrgBonusState.Locked)).toBe(false);
    expect(isKiloPassOrgPositiveBonusState(KiloPassOrgBonusState.Expired)).toBe(false);
    expect(isKiloPassOrgPositiveBonusState(KiloPassOrgBonusState.Missed)).toBe(false);
  });
});
