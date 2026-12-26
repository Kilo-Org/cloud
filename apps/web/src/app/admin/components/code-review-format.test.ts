import { describe, expect, it } from '@jest/globals';

import { formatCodeReviewSeconds } from './code-review-format';

describe('formatCodeReviewSeconds', () => {
  it('formats missing and dash-eligible durations', () => {
    expect(formatCodeReviewSeconds(undefined)).toBe('-');
    expect(formatCodeReviewSeconds(0, { dashForZero: true })).toBe('-');
    expect(formatCodeReviewSeconds(-1, { dashForNonPositive: true })).toBe('-');
  });

  it('clamps zero, negative, and sub-second durations when requested', () => {
    expect(formatCodeReviewSeconds(0.5, { clampSubSecondToZero: true })).toBe('0s');
    expect(formatCodeReviewSeconds(0, { clampSubSecondToZero: true })).toBe('0s');
    expect(formatCodeReviewSeconds(-5, { clampSubSecondToZero: true })).toBe('0s');
  });

  it('carries a rounded 60-second remainder into the next unit', () => {
    expect(formatCodeReviewSeconds(59.6)).toBe('1m');
    expect(formatCodeReviewSeconds(119.6)).toBe('2m');
    expect(formatCodeReviewSeconds(3599.6)).toBe('1h');
    expect(formatCodeReviewSeconds(3599.6, { includeSecondsInMinutes: false })).toBe('1h');
  });

  it('formats ordinary durations', () => {
    expect(formatCodeReviewSeconds(42)).toBe('42s');
    expect(formatCodeReviewSeconds(90)).toBe('1m 30s');
    expect(formatCodeReviewSeconds(3661)).toBe('1.0h');
  });
});
