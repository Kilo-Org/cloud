import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  KILO_PASS_ORG_AGREEMENT_STATES,
  KILO_PASS_ORG_BONUS_MODES,
  KILO_PASS_ORG_BONUS_STATES,
  KILO_PASS_ORG_LIVE_AGREEMENT_STATES,
  KILO_PASS_ORG_PROCESSING_CONDITIONS,
  KILO_PASS_ORG_PROCESSING_RUN_STATES,
  KILO_PASS_ORG_SUMMARY_STATES,
  KiloPassOrgAgreementState,
  KiloPassOrgBonusMode,
  KiloPassOrgBonusState,
  KiloPassOrgProcessingCondition,
  KiloPassOrgProcessingRunState,
  KiloPassOrgSummaryState,
  classifyKiloPassOrgProcessingCondition,
  isKiloPassOrgLiveAgreementState,
  type KiloPassOrgAgreementState as KiloPassOrgAgreementStateValue,
  type KiloPassOrgBonusMode as KiloPassOrgBonusModeValue,
  type KiloPassOrgBonusState as KiloPassOrgBonusStateValue,
  type KiloPassOrgTerms,
  type KiloPassOrgLiveAgreementState,
  type KiloPassOrgProcessingCondition as KiloPassOrgProcessingConditionValue,
  type KiloPassOrgProcessingRunState as KiloPassOrgProcessingRunStateValue,
  type KiloPassOrgSummaryState as KiloPassOrgSummaryStateValue,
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

  it('keeps canonical processing run states and derived tuples in sync', () => {
    expect(KILO_PASS_ORG_PROCESSING_RUN_STATES).toEqual([
      'pending',
      'running',
      'succeeded',
      'blocked',
      'failed',
    ]);
    expect(Object.values(KiloPassOrgProcessingRunState)).toEqual([
      ...KILO_PASS_ORG_PROCESSING_RUN_STATES,
    ]);
    expectTypeOf<KiloPassOrgProcessingRunStateValue>().toEqualTypeOf<
      (typeof KILO_PASS_ORG_PROCESSING_RUN_STATES)[number]
    >();
  });

  it('classifies every processing condition into a canonical attention kind', () => {
    expect(KILO_PASS_ORG_SUMMARY_STATES).toEqual([
      'unavailable',
      'pending_payment',
      'active',
      'cancel_at_period_end',
      'ended',
      'blocked',
      'failed',
    ]);
    expect(Object.values(KiloPassOrgSummaryState)).toEqual([...KILO_PASS_ORG_SUMMARY_STATES]);
    expectTypeOf<KiloPassOrgSummaryStateValue>().toEqualTypeOf<
      (typeof KILO_PASS_ORG_SUMMARY_STATES)[number]
    >();
    expect(classifyKiloPassOrgProcessingCondition('ready')).toBeNull();
    expect(classifyKiloPassOrgProcessingCondition(null)).toBeNull();
    expect(classifyKiloPassOrgProcessingCondition(undefined)).toBeNull();
    expect(classifyKiloPassOrgProcessingCondition('manual')).toBe('manual');
    expect(classifyKiloPassOrgProcessingCondition('blocked')).toBe('blocked');
    expect(classifyKiloPassOrgProcessingCondition('overallocated')).toBe('overallocated');
    expect(classifyKiloPassOrgProcessingCondition('failed')).toBe('failed');
    expect(classifyKiloPassOrgProcessingCondition('suspended_for_review')).toBe('payment_review');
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
    expectTypeOf<KiloPassOrgBonusStateValue>().toEqualTypeOf<
      (typeof KILO_PASS_ORG_BONUS_STATES)[number]
    >();
  });

  it('keeps canonical bonus modes and terms contract in sync', () => {
    expect(KILO_PASS_ORG_BONUS_MODES).toEqual(['after_base', 'upfront']);
    expect(Object.values(KiloPassOrgBonusMode)).toEqual([...KILO_PASS_ORG_BONUS_MODES]);
    expectTypeOf<KiloPassOrgBonusModeValue>().toEqualTypeOf<
      (typeof KILO_PASS_ORG_BONUS_MODES)[number]
    >();
    expectTypeOf<KiloPassOrgTerms['bonusMode']>().toEqualTypeOf<KiloPassOrgBonusModeValue>();
  });
});
