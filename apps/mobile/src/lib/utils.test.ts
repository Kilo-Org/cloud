import { afterEach, describe, expect, it, vi } from 'vitest';

import { lookup, relativeTime, timeAgo } from './utils';

describe('lookup', () => {
  const dictionary: Readonly<Record<string, string>> = { known: 'value' };
  const numeric: Readonly<Record<string, number>> = { zero: 0 };

  it('returns the value for an own key without widening its type', () => {
    const expected: string | undefined = lookup(dictionary, 'known');
    expect(expected).toBe('value');
    expect(lookup(numeric, 'zero')).toBe(0);
  });

  it('returns undefined for a missing key', () => {
    expect(lookup(dictionary, 'missing')).toBeUndefined();
  });

  it('returns undefined for inherited Object.prototype keys', () => {
    expect(lookup(dictionary, 'constructor')).toBeUndefined();
    expect(lookup(dictionary, 'toString')).toBeUndefined();
    expect(lookup(dictionary, 'hasOwnProperty')).toBeUndefined();
  });
});

describe('timeAgo', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses the passed locale for the relative-time words', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-23T12:00:00Z'));
    const fiveMinutesAgo = new Date('2026-08-23T11:55:00Z');

    expect(timeAgo(fiveMinutesAgo, 'en')).toBe('5 minutes ago');
    expect(timeAgo(fiveMinutesAgo, 'de')).toBe('vor 5 Minuten');
  });

  it('returns the catalog just-now string for sub-minute ages', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-23T12:00:00Z'));
    const thirtySecondsAgo = new Date('2026-08-23T11:59:30Z');

    expect(timeAgo(thirtySecondsAgo, 'en')).toBe('Just now');
  });

  it('derives the label from the passed clock so a tick can advance it', () => {
    const created = new Date('2026-08-23T11:59:30Z');

    expect(timeAgo(created, 'en', Date.parse('2026-08-23T12:00:00Z'))).toBe('Just now');
    expect(timeAgo(created, 'en', Date.parse('2026-08-23T12:00:29Z'))).toBe('Just now');
    expect(timeAgo(created, 'en', Date.parse('2026-08-23T12:00:30Z'))).toBe('1 minute ago');
    expect(timeAgo(created, 'en', Date.parse('2026-08-23T12:05:30Z'))).toBe('6 minutes ago');
  });

  it('reads a future instant forward, for a scheduled wake', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-23T12:00:00Z'));

    expect(relativeTime(new Date('2026-08-23T12:05:00Z'), 'en')).toBe('in 5 minutes');
    expect(relativeTime(new Date('2026-08-23T14:00:00Z'), 'en')).toBe('in 2 hours');
    expect(relativeTime(new Date('2026-08-23T12:00:30Z'), 'en')).toBe('Just now');
  });

  it('reads an event stamped after a trailing clock sample as now, never as ahead', () => {
    const sampled = Date.parse('2026-08-23T14:34:00Z');
    const answered = new Date('2026-08-23T14:35:05Z');

    expect(timeAgo(answered, 'en', sampled)).toBe('Just now');
    expect(timeAgo(new Date('2026-08-23T16:00:00Z'), 'en', sampled)).toBe('Just now');
  });

  it('omits an invalid timestamp instead of formatting a relative time', () => {
    expect(timeAgo(new Date(Number.NaN))).toBe('');
  });
});
