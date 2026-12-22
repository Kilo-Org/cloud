import { describe, expect, it } from 'vitest';

import {
  KILO_PASS_ORG_AGREEMENT_STATES as ENTRYPOINT_AGREEMENT_STATES,
  KILO_PASS_ORG_PROCESSING_CONDITIONS as ENTRYPOINT_PROCESSING_CONDITIONS,
  KiloPassOrgAgreementState as ENTRYPOINT_AGREEMENT_STATE,
  KiloPassOrgProcessingCondition as ENTRYPOINT_PROCESSING_CONDITION,
} from './index';
import {
  KILO_PASS_ORG_AGREEMENT_STATES,
  KILO_PASS_ORG_PROCESSING_CONDITIONS,
  KILO_PASS_ORG_SUMMARY_STATES,
  KiloPassOrgAgreementState,
  KiloPassOrgProcessingCondition,
} from './kilo-pass-org';

describe('organization Kilo Pass commerce contract', () => {
  it('keeps persisted agreement states in check-constraint order', () => {
    expect(KILO_PASS_ORG_AGREEMENT_STATES).toEqual([
      'pending_payment',
      'active',
      'cancel_at_period_end',
      'ended',
    ]);
    expect(Object.values(KiloPassOrgAgreementState)).toEqual(KILO_PASS_ORG_AGREEMENT_STATES);
  });

  it('keeps persisted processing conditions in check-constraint order', () => {
    expect(KILO_PASS_ORG_PROCESSING_CONDITIONS).toEqual([
      'ready',
      'manual',
      'blocked',
      'overallocated',
      'failed',
      'suspended_for_review',
    ]);
    expect(Object.values(KiloPassOrgProcessingCondition)).toEqual(
      KILO_PASS_ORG_PROCESSING_CONDITIONS
    );
  });

  it('derives summary states from the agreement states', () => {
    expect(KILO_PASS_ORG_SUMMARY_STATES).toEqual([
      'unavailable',
      ...KILO_PASS_ORG_AGREEMENT_STATES,
      'blocked',
      'failed',
    ]);
  });

  it('re-exports the same canonical contract through the commerce entrypoint', () => {
    expect(ENTRYPOINT_AGREEMENT_STATE).toBe(KiloPassOrgAgreementState);
    expect(ENTRYPOINT_PROCESSING_CONDITION).toBe(KiloPassOrgProcessingCondition);
    expect(ENTRYPOINT_AGREEMENT_STATES).toBe(KILO_PASS_ORG_AGREEMENT_STATES);
    expect(ENTRYPOINT_PROCESSING_CONDITIONS).toBe(KILO_PASS_ORG_PROCESSING_CONDITIONS);
  });
});
