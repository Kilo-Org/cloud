import { describe, expect, it } from 'vitest';

import { CLOUD_AGENT_MIN_BALANCE_DOLLARS } from '@kilocode/app-shared/cloud-agent';

import {
  isModelAllowedWithLimitedAccess,
  resolveNewSessionEligibility,
  resolveNewSessionModelBlock,
} from './new-session-eligibility';

const minimum = CLOUD_AGENT_MIN_BALANCE_DOLLARS;

describe('resolveNewSessionEligibility', () => {
  it('marks a settled balance below the shared minimum as limited', () => {
    expect(
      resolveNewSessionEligibility({
        isRemoteTarget: false,
        isLoading: false,
        isError: false,
        balance: minimum - 0.01,
      })
    ).toEqual({
      status: 'limited',
      balance: minimum - 0.01,
      minimumBalanceDollars: minimum,
    });
  });

  it('marks a settled balance at or above the shared minimum as eligible', () => {
    expect(
      resolveNewSessionEligibility({
        isRemoteTarget: false,
        isLoading: false,
        isError: false,
        balance: minimum,
      }).status
    ).toBe('eligible');
  });

  it('stays unknown while loading, on error, without data, or on a remote target', () => {
    const cases = [
      { isRemoteTarget: true, isLoading: false, isError: false, balance: 0 },
      { isRemoteTarget: false, isLoading: true, isError: false, balance: 0 },
      { isRemoteTarget: false, isLoading: false, isError: true, balance: 0 },
      { isRemoteTarget: false, isLoading: false, isError: false, balance: undefined },
    ];
    for (const input of cases) {
      expect(resolveNewSessionEligibility(input)).toEqual({
        status: 'unknown',
        balance: null,
        minimumBalanceDollars: minimum,
      });
    }
  });
});

describe('isModelAllowedWithLimitedAccess', () => {
  it('allows only free or user-BYOK models', () => {
    expect(isModelAllowedWithLimitedAccess({ isFree: true, hasUserByokAvailable: false })).toBe(
      true
    );
    expect(isModelAllowedWithLimitedAccess({ isFree: false, hasUserByokAvailable: true })).toBe(
      true
    );
    expect(isModelAllowedWithLimitedAccess({ isFree: false, hasUserByokAvailable: false })).toBe(
      false
    );
    expect(isModelAllowedWithLimitedAccess({})).toBe(false);
  });
});

describe('resolveNewSessionModelBlock', () => {
  const limited = {
    status: 'limited' as const,
    balance: 0,
    minimumBalanceDollars: minimum,
  };
  const catalog = [
    { id: 'paid/model', isFree: false, hasUserByokAvailable: false },
    { id: 'free/model', isFree: true },
    { id: 'byok/model', hasUserByokAvailable: true },
  ];
  const base = {
    eligibility: limited,
    isRemoteTarget: false,
    catalogLoaded: true,
    displayModel: 'paid/model',
    catalog,
    isPinnedAgentModel: false,
  };

  it('blocks a paid selection with limited access once the catalog loaded', () => {
    expect(resolveNewSessionModelBlock(base)).toBe('selection');
  });

  it('blocks a paid pinned agent model with limited access', () => {
    expect(resolveNewSessionModelBlock({ ...base, isPinnedAgentModel: true })).toBe('pinned');
  });

  it('allows a free or BYOK selection and a missing catalog model blocks', () => {
    expect(resolveNewSessionModelBlock({ ...base, displayModel: 'free/model' })).toBeNull();
    expect(resolveNewSessionModelBlock({ ...base, displayModel: 'byok/model' })).toBeNull();
    expect(resolveNewSessionModelBlock({ ...base, displayModel: 'missing/model' })).toBe(
      'selection'
    );
  });

  it('does not block while unknown, eligible, loading, remote, or empty', () => {
    const cases = [
      {
        eligibility: { status: 'unknown' as const, balance: null, minimumBalanceDollars: minimum },
      },
      { eligibility: { status: 'eligible' as const, balance: 5, minimumBalanceDollars: minimum } },
      { catalogLoaded: false },
      { isRemoteTarget: true },
      { displayModel: '' },
    ];
    for (const overrides of cases) {
      expect(resolveNewSessionModelBlock({ ...base, ...overrides })).toBeNull();
    }
  });
});
