import { describe, expect, it } from '@jest/globals';
import { formatByokDate, normalizeTimestamp } from './format-date';

describe('formatByokDate', () => {
  it('formats timestamps as US dates in UTC so SSR and hydration agree', () => {
    expect(formatByokDate('2026-01-01T00:30:00.000Z')).toBe('1/1/2026');
    expect(formatByokDate('2025-12-31T23:30:00.000Z')).toBe('12/31/2025');
  });

  it('normalizes Postgres timestamptz text and offset variants to ISO-8601', () => {
    expect(normalizeTimestamp('2026-04-29 01:16:12.945+00')).toBe('2026-04-29T01:16:12.945+00:00');
    expect(normalizeTimestamp('2026-04-29 23:16:12.945-07')).toBe('2026-04-29T23:16:12.945-07:00');
    expect(normalizeTimestamp('2026-04-29 01:16:12+0000')).toBe('2026-04-29T01:16:12+00:00');
    expect(normalizeTimestamp('2026-04-29T01:16:12.945Z')).toBe('2026-04-29T01:16:12.945Z');
  });

  it('formats Postgres timestamptz text and offset variants', () => {
    expect(formatByokDate('2026-04-29 01:16:12.945+00')).toBe('4/29/2026');
    expect(formatByokDate('2026-04-29 23:16:12.945-07')).toBe('4/30/2026');
    expect(formatByokDate('2026-04-29 01:16:12+0000')).toBe('4/29/2026');
  });

  it('keeps the invalid-date fallback stable for malformed timestamps', () => {
    expect(formatByokDate('not-a-date')).toBe('Invalid Date');
  });
});
