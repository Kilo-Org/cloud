import { describe, expect, it } from 'vitest';

import {
  getSecurityAnalysisCapacityState,
  getSecurityFindingsPagesCapacityState,
  getSecurityFindingsPagesRefetchInterval,
  SECURITY_ANALYSIS_CAPACITY_POLL_MS,
} from '@/lib/security-analysis-capacity';

const idle = { isLoading: false, isError: false };

describe('Security Agent analysis capacity state', () => {
  it('is available exactly when the server would allow a start', () => {
    // Matches canStartAnalysis: runningCount < concurrencyLimit.
    expect(
      getSecurityAnalysisCapacityState({ ...idle, runningCount: 0, concurrencyLimit: 3 })
    ).toBe('available');
    expect(
      getSecurityAnalysisCapacityState({ ...idle, runningCount: 2, concurrencyLimit: 3 })
    ).toBe('available');
    expect(
      getSecurityAnalysisCapacityState({ ...idle, runningCount: 3, concurrencyLimit: 3 })
    ).toBe('full');
  });

  it('reports full when the owner already exceeds the limit', () => {
    // A lowered limit (or a cap change mid-flight) can leave more analyses
    // running than the limit allows; the action must stay blocked either way.
    expect(
      getSecurityAnalysisCapacityState({ ...idle, runningCount: 4, concurrencyLimit: 3 })
    ).toBe('full');
    expect(
      getSecurityAnalysisCapacityState({ ...idle, runningCount: 0, concurrencyLimit: 0 })
    ).toBe('full');
  });

  it('reports a failed read before any count state', () => {
    expect(
      getSecurityAnalysisCapacityState({
        isLoading: false,
        isError: true,
        runningCount: undefined,
        concurrencyLimit: undefined,
      })
    ).toBe('error');
    // A failed background refetch keeps the last counts, but the read itself
    // still failed: a retry, not a spinner, is what the user needs.
    expect(
      getSecurityAnalysisCapacityState({
        isLoading: false,
        isError: true,
        runningCount: 0,
        concurrencyLimit: 3,
      })
    ).toBe('error');
  });

  it('stays loading until a read settles with both counters', () => {
    expect(
      getSecurityAnalysisCapacityState({
        isLoading: true,
        isError: false,
        runningCount: undefined,
        concurrencyLimit: undefined,
      })
    ).toBe('loading');
    expect(
      getSecurityAnalysisCapacityState({
        isLoading: false,
        isError: false,
        runningCount: 1,
        concurrencyLimit: undefined,
      })
    ).toBe('loading');
  });

  it('polls on a bounded interval while at the limit', () => {
    expect(SECURITY_ANALYSIS_CAPACITY_POLL_MS).toBeGreaterThan(0);
    expect(SECURITY_ANALYSIS_CAPACITY_POLL_MS).toBeLessThanOrEqual(10_000);
  });
});

describe('getSecurityFindingsPagesCapacityState', () => {
  const settled = { isLoading: false, isError: false, isFetchNextPageError: false };

  it('derives capacity from the most recently fetched page', () => {
    expect(
      getSecurityFindingsPagesCapacityState({
        ...settled,
        pages: [
          { runningCount: 0, concurrencyLimit: 1 },
          { runningCount: 1, concurrencyLimit: 1 },
        ],
      })
    ).toBe('full');
    expect(
      getSecurityFindingsPagesCapacityState({
        ...settled,
        pages: [
          { runningCount: 1, concurrencyLimit: 1 },
          { runningCount: 0, concurrencyLimit: 1 },
        ],
      })
    ).toBe('available');
  });

  it('stays loading while no page has delivered counters', () => {
    expect(getSecurityFindingsPagesCapacityState({ ...settled, pages: undefined })).toBe('loading');
    expect(getSecurityFindingsPagesCapacityState({ ...settled, pages: [] })).toBe('loading');
    expect(
      getSecurityFindingsPagesCapacityState({
        ...settled,
        pages: [{}],
      })
    ).toBe('loading');
  });

  it('reports a page-one refetch failure as an error', () => {
    expect(
      getSecurityFindingsPagesCapacityState({
        ...settled,
        pages: [{ runningCount: 0, concurrencyLimit: 3 }],
        isError: true,
      })
    ).toBe('error');
  });

  it('preserves delivered capacity when the next page fails', () => {
    expect(
      getSecurityFindingsPagesCapacityState({
        ...settled,
        pages: [{ runningCount: 0, concurrencyLimit: 3 }],
        isError: true,
        isFetchNextPageError: true,
      })
    ).toBe('available');
    expect(
      getSecurityFindingsPagesCapacityState({
        ...settled,
        pages: [{ runningCount: 3, concurrencyLimit: 3 }],
        isError: true,
        isFetchNextPageError: true,
      })
    ).toBe('full');
  });
});

describe('getSecurityFindingsPagesRefetchInterval', () => {
  it('polls the findings pages while capacity is full', () => {
    expect(
      getSecurityFindingsPagesRefetchInterval({
        pages: [{ runningCount: 3, concurrencyLimit: 3 }],
        hasError: false,
      })
    ).toBe(SECURITY_ANALYSIS_CAPACITY_POLL_MS);
  });

  it('does not poll while capacity is available or unknown', () => {
    expect(
      getSecurityFindingsPagesRefetchInterval({
        pages: [{ runningCount: 2, concurrencyLimit: 3 }],
        hasError: false,
      })
    ).toBe(false);
    expect(getSecurityFindingsPagesRefetchInterval({ pages: undefined, hasError: false })).toBe(
      false
    );
    expect(getSecurityFindingsPagesRefetchInterval({ pages: [], hasError: false })).toBe(false);
  });

  it('stops polling when the read failed so Retry owns recovery', () => {
    expect(
      getSecurityFindingsPagesRefetchInterval({
        pages: [{ runningCount: 3, concurrencyLimit: 3 }],
        hasError: true,
      })
    ).toBe(false);
  });
});
