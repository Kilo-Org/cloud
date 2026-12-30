import { describe, expect, it } from '@jest/globals';
import { nextCronOccurrence } from './cron-occurrences';

describe('nextCronOccurrence', () => {
  it('shifts fixed times inside a spring-forward gap by the gap duration', () => {
    const first = nextCronOccurrence(
      '30 2 * * *',
      'America/New_York',
      new Date('2026-03-08T05:00:00Z')
    );
    expect(first?.toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(nextCronOccurrence('30 2 * * *', 'America/New_York', first!)?.toISOString()).toBe(
      '2026-03-09T06:30:00.000Z'
    );
  });

  it('keeps interval occurrences shifted into the gap day', () => {
    const first = nextCronOccurrence(
      '*/30 2 * * *',
      'America/New_York',
      new Date('2026-03-08T00:00:00Z')
    );
    expect(first?.toISOString()).toBe('2026-03-08T07:00:00.000Z');
    expect(nextCronOccurrence('*/30 2 * * *', 'America/New_York', first!)?.toISOString()).toBe(
      '2026-03-08T07:30:00.000Z'
    );
  });

  it('returns a gap-shifted occurrence when the cursor is past the gap end', () => {
    expect(
      nextCronOccurrence(
        '30 2 * * *',
        'America/New_York',
        new Date('2026-03-08T07:15:00Z')
      )?.toISOString()
    ).toBe('2026-03-08T07:30:00.000Z');
  });

  it('matches the gap shift in other timezones', () => {
    expect(
      nextCronOccurrence(
        '30 2 * * *',
        'Europe/Berlin',
        new Date('2026-03-29T00:00:00Z')
      )?.toISOString()
    ).toBe('2026-03-29T01:30:00.000Z');
  });

  it('runs a repeated fall-back time once and keeps the next day distinct', () => {
    const first = nextCronOccurrence(
      '30 1 * * *',
      'America/New_York',
      new Date('2026-11-01T05:00:00Z')
    );
    expect(first?.toISOString()).toBe('2026-11-01T05:30:00.000Z');
    expect(nextCronOccurrence('30 1 * * *', 'America/New_York', first!)?.toISOString()).toBe(
      '2026-11-02T06:30:00.000Z'
    );
  });

  it('selects the earlier occurrence for a 30-minute fall-back', () => {
    expect(
      nextCronOccurrence(
        '45 1 * * *',
        'Australia/Lord_Howe',
        new Date('2026-04-04T14:00:00Z')
      )?.toISOString()
    ).toBe('2026-04-04T14:45:00.000Z');
  });

  it('selects the earlier occurrence for a two-hour fall-back', () => {
    expect(
      nextCronOccurrence(
        '30 1 * * *',
        'Antarctica/Troll',
        new Date('2026-10-24T23:00:00Z')
      )?.toISOString()
    ).toBe('2026-10-24T23:30:00.000Z');
  });

  it('returns null for an invalid reference date', () => {
    expect(nextCronOccurrence('* * * * *', 'UTC', new Date('not-a-date'))).toBeNull();
  });
});
