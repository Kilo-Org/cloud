import webPackageJson from '../../package.json';
import {
  MIN_CRON_INTERVAL_MS,
  validateCronExpression,
  enforcesMinimumInterval,
  isValidTimezone,
} from './cron-validation';

describe('web cron validation', () => {
  it('pins the croner version used by the web cron helpers', () => {
    expect(webPackageJson.dependencies.croner).toBe('11.1.0');
  });

  it('uses the shared 1-minute minimum interval', () => {
    expect(MIN_CRON_INTERVAL_MS).toBe(60_000);
  });

  it('accepts valid 5-field expressions', () => {
    expect(validateCronExpression('0 9 * * 1-5')).toEqual({ valid: true });
    expect(validateCronExpression('*/5 * * * *')).toEqual({ valid: true });
    expect(validateCronExpression('* * * * *')).toEqual({ valid: true });
  });

  it('rejects invalid and empty expressions', () => {
    expect(validateCronExpression('not a cron').valid).toBe(false);
    expect(validateCronExpression('').valid).toBe(false);
  });

  it('accepts every-minute and every-5-minute schedules by default', () => {
    expect(enforcesMinimumInterval('* * * * *', 'UTC')).toBe(true);
    expect(enforcesMinimumInterval('*/5 * * * *', 'UTC')).toBe(true);
  });

  it('rejects invalid expressions and respects a custom minimum interval', () => {
    expect(enforcesMinimumInterval('invalid', 'UTC')).toBe(false);
    expect(enforcesMinimumInterval('* * * * *', 'UTC', 300_000)).toBe(false);
    expect(enforcesMinimumInterval('*/5 * * * *', 'UTC', 300_000)).toBe(true);
  });

  it('validates IANA timezones', () => {
    expect(isValidTimezone('UTC')).toBe(true);
    expect(isValidTimezone('America/New_York')).toBe(true);
    expect(isValidTimezone('NotATimezone')).toBe(false);
    expect(isValidTimezone('')).toBe(false);
  });
});
