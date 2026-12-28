import { describe, it, expect } from 'vitest';
import {
  MIN_CRON_INTERVAL_MS,
  validateCronExpression,
  enforcesMinimumInterval,
  computeNextCronTime,
  isValidTimezone,
  type CronFactory,
} from './cron-validation';

const START = new Date('2026-01-01T00:00:00.000Z');

/** Deterministic CronFactory that advances by a fixed interval per occurrence. */
function fixedIntervalFactory(intervalMs: number): CronFactory {
  return expression => {
    if (!expression.trim() || expression === 'invalid') {
      throw new Error('Invalid cron expression');
    }
    return {
      nextRun(after?: Date) {
        const base = after ?? START;
        if (Number.isNaN(base.getTime())) return null;
        return new Date(base.getTime() + intervalMs);
      },
    };
  };
}

describe('validateCronExpression', () => {
  it('accepts valid expressions', () => {
    expect(validateCronExpression('*/5 * * * *', fixedIntervalFactory(300_000))).toEqual({
      valid: true,
    });
  });

  it('rejects invalid expressions with an error message', () => {
    const result = validateCronExpression('invalid', fixedIntervalFactory(60_000));
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.error).toBeTruthy();
    }
  });

  it('rejects empty string', () => {
    expect(validateCronExpression('', fixedIntervalFactory(60_000)).valid).toBe(false);
  });
});

describe('enforcesMinimumInterval', () => {
  it.each(['0,1 0 * * * *', '* * * * * *', '*/30 * * * * *', '0-5 0 0 * * *'])(
    'rejects %s, which can run twice in one minute',
    expression => {
      expect(enforcesMinimumInterval(expression, 'UTC', fixedIntervalFactory(3_600_000))).toBe(
        false
      );
    }
  );

  it('accepts one fixed second', () => {
    expect(enforcesMinimumInterval('0 */5 * * * *', 'UTC', fixedIntervalFactory(300_000))).toBe(
      true
    );
  });
  it('defaults to a 1-minute minimum', () => {
    expect(MIN_CRON_INTERVAL_MS).toBe(60_000);
  });

  it('accepts an every-minute schedule by default', () => {
    expect(enforcesMinimumInterval('* * * * *', 'UTC', fixedIntervalFactory(60_000))).toBe(true);
  });

  it('accepts a five-minute schedule by default', () => {
    expect(enforcesMinimumInterval('*/5 * * * *', 'UTC', fixedIntervalFactory(300_000))).toBe(true);
  });

  it('rejects a schedule faster than the default minimum', () => {
    expect(enforcesMinimumInterval('* * * * *', 'UTC', fixedIntervalFactory(30_000))).toBe(false);
  });

  it('returns false for invalid expressions', () => {
    expect(enforcesMinimumInterval('invalid', 'UTC', fixedIntervalFactory(60_000))).toBe(false);
  });

  it('respects a custom minimum interval', () => {
    expect(enforcesMinimumInterval('* * * * *', 'UTC', fixedIntervalFactory(60_000), 300_000)).toBe(
      false
    );
    expect(
      enforcesMinimumInterval('*/5 * * * *', 'UTC', fixedIntervalFactory(300_000), 300_000)
    ).toBe(true);
  });
});

describe('computeNextCronTime', () => {
  it('returns the next occurrence after the reference time', () => {
    const next = computeNextCronTime('* * * * *', 'UTC', fixedIntervalFactory(60_000));
    expect(next?.getTime()).toBe(START.getTime() + 60_000);
  });

  it('advances after a supplied reference date', () => {
    const after = new Date(START.getTime() + 5 * 60_000);
    const next = computeNextCronTime('* * * * *', 'UTC', fixedIntervalFactory(60_000), after);
    expect(next?.getTime()).toBe(after.getTime() + 60_000);
  });

  it('returns null for invalid expressions or invalid dates', () => {
    expect(computeNextCronTime('invalid', 'UTC', fixedIntervalFactory(60_000))).toBeNull();
    expect(
      computeNextCronTime('* * * * *', 'UTC', fixedIntervalFactory(60_000), new Date('not-a-date'))
    ).toBeNull();
  });
});

describe('isValidTimezone', () => {
  it('accepts valid IANA timezones', () => {
    expect(isValidTimezone('UTC')).toBe(true);
    expect(isValidTimezone('America/New_York')).toBe(true);
  });

  it('rejects invalid timezones', () => {
    expect(isValidTimezone('NotATimezone')).toBe(false);
    expect(isValidTimezone('')).toBe(false);
  });
});
