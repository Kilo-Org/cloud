import { describe, expect, it } from 'vitest';
import {
  PULL_REQUEST_STATES,
  normalizePullRequestState,
  normalizePullRequestStateWithFallback,
} from './session-associated-pr';

describe('normalizePullRequestStateWithFallback', () => {
  it('preserves canonical pull request states', () => {
    for (const state of PULL_REQUEST_STATES) {
      expect(normalizePullRequestStateWithFallback(state, 'unknown')).toBe(state);
      expect(normalizePullRequestStateWithFallback(state, 'closed')).toBe(state);
    }
    expect(normalizePullRequestStateWithFallback('unknown', 'closed')).toBe('unknown');
  });

  it('uses the caller fallback for unrecognized and empty strings', () => {
    expect(normalizePullRequestStateWithFallback('pending', 'closed')).toBe('closed');
    expect(normalizePullRequestStateWithFallback('pending', 'unknown')).toBe('unknown');
    expect(normalizePullRequestStateWithFallback('', 'closed')).toBe('closed');
    expect(normalizePullRequestStateWithFallback('', 'unknown')).toBe('unknown');
  });

  it('returns unknown for missing values regardless of the fallback', () => {
    expect(normalizePullRequestStateWithFallback(null, 'closed')).toBe('unknown');
    expect(normalizePullRequestStateWithFallback(undefined, 'closed')).toBe('unknown');
    expect(normalizePullRequestStateWithFallback(null, 'unknown')).toBe('unknown');
    expect(normalizePullRequestStateWithFallback(undefined, 'unknown')).toBe('unknown');
  });
});

describe('normalizePullRequestState', () => {
  it('preserves canonical states and maps unrecognized values to closed', () => {
    for (const state of PULL_REQUEST_STATES) {
      expect(normalizePullRequestState(state)).toBe(state);
    }
    expect(normalizePullRequestState('unknown')).toBe('unknown');
    expect(normalizePullRequestState('pending')).toBe('closed');
    expect(normalizePullRequestState('')).toBe('closed');
  });

  it('returns unknown for missing values', () => {
    expect(normalizePullRequestState(null)).toBe('unknown');
    expect(normalizePullRequestState(undefined)).toBe('unknown');
  });
});
