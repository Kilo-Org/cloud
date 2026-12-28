import { describe, expect, it } from '@jest/globals';
import { cronToSchedule, describeCron, formatTime12h } from './describe-cron';

describe('cronToSchedule', () => {
  it('parses canonical simple schedules', () => {
    expect(cronToSchedule('*/10 * * * *')).toMatchObject({
      frequency: 'every-n-minutes',
      intervalMinutes: 10,
    });
    expect(cronToSchedule('*/1 * * * *')).toMatchObject({
      frequency: 'every-n-minutes',
      intervalMinutes: 1,
    });
    expect(cronToSchedule('*/59 * * * *')).toMatchObject({
      frequency: 'every-n-minutes',
      intervalMinutes: 59,
    });
    expect(cronToSchedule('0 * * * *')).toMatchObject({ frequency: 'hourly', minute: 0 });
    expect(cronToSchedule('59 * * * *')).toMatchObject({ frequency: 'hourly', minute: 59 });
    expect(cronToSchedule('0 9 31 * *')).toMatchObject({
      frequency: 'monthly',
      hour: 9,
      minute: 0,
      monthDay: 31,
    });
    expect(cronToSchedule('30 8 * * *')).toMatchObject({
      frequency: 'daily',
      hour: 8,
      minute: 30,
    });
    expect(cronToSchedule('30 8 * * 1-5')).toMatchObject({ frequency: 'weekdays' });
    expect(cronToSchedule('30 8 * * 0,6')).toMatchObject({
      frequency: 'weekly',
      days: [true, false, false, false, false, false, true],
    });
  });

  it('rejects malformed and out-of-range expressions', () => {
    for (const invalid of [
      '',
      '   ',
      'not a schedule',
      '*/0 * * * *',
      '*/60 * * * *',
      '*/abc * * * *',
      '*/10abc * * * *',
      '60 * * * *',
      '99 99 * * *',
      '0 9 0 * *',
      '0 9 32 * *',
      '0 9 * * 7',
    ]) {
      expect(cronToSchedule(invalid)).toBeNull();
    }
  });
});

describe('formatTime12h', () => {
  it('formats hours and minutes in 12-hour time', () => {
    expect(formatTime12h(0, 0)).toBe('12:00 AM');
    expect(formatTime12h(9, 5)).toBe('9:05 AM');
    expect(formatTime12h(12, 0)).toBe('12:00 PM');
    expect(formatTime12h(23, 59)).toBe('11:59 PM');
  });
});

describe('describeCron', () => {
  it('returns an empty string for blank input', () => {
    expect(describeCron('')).toBe('');
    expect(describeCron('   ')).toBe('');
  });

  it('describes valid simple schedules', () => {
    expect(describeCron('*/1 * * * *')).toBe('Every minute');
    expect(describeCron('*/10 * * * *')).toBe('Every 10 minutes');
    expect(describeCron('0 * * * *')).toBe('Every hour');
    expect(describeCron('5 * * * *')).toBe('Every hour at :05');
    expect(describeCron('0 9 1 * *')).toBe('Monthly on the 1st at 9:00 AM');
    expect(describeCron('0 9 22 * *')).toBe('Monthly on the 22nd at 9:00 AM');
    expect(describeCron('30 8 * * *')).toBe('Daily at 8:30 AM');
    expect(describeCron('30 8 * * 1-5')).toBe('Weekdays at 8:30 AM');
    expect(describeCron('30 8 * * 3')).toBe('Weekly on Wed at 8:30 AM');
    expect(describeCron('30 8 * * 6,0')).toBe('Sun, Sat at 8:30 AM');
    expect(describeCron('30 8 * * 1,3,1')).toBe('Mon, Wed at 8:30 AM');
  });

  it('falls back to the raw cron string for invalid or unsupported expressions', () => {
    for (const invalid of [
      '*/0 * * * *',
      '*/60 * * * *',
      '*/abc * * * *',
      '60 * * * *',
      '99 99 * * *',
      '0 9 0 * *',
      '0 9 32 * *',
      '0 9 * * 7',
      '0 9 * 1 *',
      'not a schedule',
    ]) {
      expect(describeCron(invalid)).toBe(invalid);
    }
  });
});
