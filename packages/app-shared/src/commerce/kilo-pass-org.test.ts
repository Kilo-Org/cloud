import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  KILO_PASS_ORG_AGREEMENT_STATES,
  KILO_PASS_ORG_BONUS_STATES,
  KILO_PASS_ORG_LIVE_AGREEMENT_STATES,
  KILO_PASS_ORG_PROCESSING_CONDITIONS,
  KILO_PASS_ORG_STATES,
  KiloPassOrgAgreementState,
  KiloPassOrgBonusState,
  KiloPassOrgProcessingCondition,
  KiloPassOrgState,
  getKiloPassOrgConditionKind,
  isKiloPassOrgLiveAgreementState,
  type KiloPassOrgAgreementState as KiloPassOrgAgreementStateValue,
  type KiloPassOrgBonusState as KiloPassOrgBonusStateValue,
  type KiloPassOrgConditionKind,
  type KiloPassOrgLiveAgreementState,
  type KiloPassOrgProcessingCondition as KiloPassOrgProcessingConditionValue,
  type KiloPassOrgState as KiloPassOrgStateValue,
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

  it('keeps canonical Org Kilo Pass states and derived tuples in sync', () => {
    expect(KILO_PASS_ORG_STATES).toEqual([
      'unavailable',
      'pending_payment',
      'active',
      'cancel_at_period_end',
      'ended',
      'blocked',
      'failed',
    ]);
    expect(Object.values(KiloPassOrgState)).toEqual([...KILO_PASS_ORG_STATES]);
    expect(KILO_PASS_ORG_STATES).not.toContain('requires_action');
    expect(KILO_PASS_ORG_STATES).not.toContain('activating');
    expectTypeOf<KiloPassOrgStateValue>().toEqualTypeOf<(typeof KILO_PASS_ORG_STATES)[number]>();
  });

  it('classifies every processing condition into a UI attention kind or null', () => {
    const expected: Record<KiloPassOrgProcessingConditionValue, KiloPassOrgConditionKind | null> = {
      ready: null,
      manual: 'manual',
      blocked: 'blocked',
      overallocated: 'overallocated',
      failed: 'failed',
      suspended_for_review: 'payment_review',
    };
    for (const condition of KILO_PASS_ORG_PROCESSING_CONDITIONS) {
      expect(getKiloPassOrgConditionKind(condition)).toBe(expected[condition]);
    }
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
});
