import { describe, it, expect } from 'vitest';
import {
  validateCronExpression,
  enforcesMinimumInterval,
  isValidTimezone,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { computeNextCronTime, createCron } from './cron';

describe('validateCronExpression', () => {
  it('accepts valid 5-field expressions', () => {
    expect(validateCronExpression('0 9 * * 1-5', createCron)).toEqual({ valid: true });
    expect(validateCronExpression('*/5 * * * *', createCron)).toEqual({ valid: true });
    expect(validateCronExpression('0 0 1 * *', createCron)).toEqual({ valid: true });
  });

  it('accepts every-minute expression', () => {
    expect(validateCronExpression('* * * * *', createCron)).toEqual({ valid: true });
  });

  it('rejects invalid expressions', () => {
    const result = validateCronExpression('not a cron', createCron);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.error).toBeTruthy();
    }
  });

  it('rejects empty string', () => {
    const result = validateCronExpression('', createCron);
    expect(result.valid).toBe(false);
  });
});

describe('computeNextCronTime', () => {
  it('returns a future Date for a valid expression', () => {
    const before = Date.now();
    const next = computeNextCronTime('* * * * *', 'UTC');
    expect(next).toBeInstanceOf(Date);
    expect(next!.getTime()).toBeGreaterThan(before);
  });

  it('returns null for invalid expression', () => {
    expect(computeNextCronTime('invalid', 'UTC')).toBeNull();
  });

  it('returns the occurrence after a given reference time, not after now', () => {
    // Every minute, anchored on a fixed reference in the past relative to "now"
    // but in the future relative to some earlier point — the result should be
    // strictly after the reference, regardless of the current wall-clock time.
    const reference = new Date(Date.now() + 5 * 60_000); // 5 minutes from now
    const next = computeNextCronTime('* * * * *', 'UTC', reference);
    expect(next).toBeInstanceOf(Date);
    expect(next!.getTime()).toBeGreaterThan(reference.getTime());
  });

  it('does not return the same occurrence twice when called again before that occurrence passes', () => {
    // Simulates the alarm firing early: compute the target occurrence, then
    // immediately ask for the "next" occurrence using that target as the reference.
    // It must advance past it instead of returning the same time again.
    const first = computeNextCronTime('* * * * *', 'UTC');
    expect(first).toBeInstanceOf(Date);
    const second = computeNextCronTime('* * * * *', 'UTC', first!);
    expect(second).toBeInstanceOf(Date);
    expect(second!.getTime()).toBeGreaterThan(first!.getTime());
  });

  it('advances across a day boundary when anchored far in the future', () => {
    // Daily-at-midnight schedule, anchored 3 days out — must skip ahead to the
    // occurrence after the anchor, not just the next occurrence after "now".
    const reference = new Date(Date.now() + 3 * 24 * 60 * 60_000);
    const next = computeNextCronTime('0 0 * * *', 'UTC', reference);
    expect(next).toBeInstanceOf(Date);
    expect(next!.getTime()).toBeGreaterThan(reference.getTime());
  });

  it('returns null instead of throwing when `after` is an Invalid Date', () => {
    const invalidDate = new Date('not-a-date');
    expect(invalidDate.getTime()).toBeNaN();
    expect(computeNextCronTime('* * * * *', 'UTC', invalidDate)).toBeNull();
  });
});

describe('enforcesMinimumInterval', () => {
  it('returns true for hourly schedule (>= 1 minute)', () => {
    expect(enforcesMinimumInterval('0 * * * *', 'UTC', createCron)).toBe(true);
  });

  it('returns true for every-5-minutes schedule', () => {
    expect(enforcesMinimumInterval('*/5 * * * *', 'UTC', createCron)).toBe(true);
  });

  it('returns true for every-minute schedule (exactly 60s)', () => {
    expect(enforcesMinimumInterval('* * * * *', 'UTC', createCron)).toBe(true);
  });

  it('returns false for invalid expression', () => {
    expect(enforcesMinimumInterval('invalid', 'UTC', createCron)).toBe(false);
  });

  it('respects custom minimum interval', () => {
    // Every minute = 60s interval; require 5 minutes minimum
    expect(enforcesMinimumInterval('* * * * *', 'UTC', createCron, 300_000)).toBe(false);
    // Every 5 minutes = 300s interval; require 5 minutes minimum
    expect(enforcesMinimumInterval('*/5 * * * *', 'UTC', createCron, 300_000)).toBe(true);
  });
});

describe('isValidTimezone', () => {
  it('accepts valid IANA timezones', () => {
    expect(isValidTimezone('UTC')).toBe(true);
    expect(isValidTimezone('America/New_York')).toBe(true);
    expect(isValidTimezone('Europe/London')).toBe(true);
    expect(isValidTimezone('Asia/Tokyo')).toBe(true);
  });

  it('rejects invalid timezones', () => {
    expect(isValidTimezone('NotATimezone')).toBe(false);
    expect(isValidTimezone('')).toBe(false);
    expect(isValidTimezone('US/Fake')).toBe(false);
  });
});
