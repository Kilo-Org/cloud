import { describe, expect, it } from '@jest/globals';
import { formatByokDate } from './format-date';

describe('formatByokDate', () => {
  it('formats timestamps as US dates in UTC so SSR and hydration agree', () => {
    expect(formatByokDate('2026-01-01T00:30:00.000Z')).toBe('1/1/2026');
    expect(formatByokDate('2025-12-31T23:30:00.000Z')).toBe('12/31/2025');
  });

  it('keeps the invalid-date fallback stable for malformed timestamps', () => {
    expect(formatByokDate('not-a-date')).toBe('Invalid Date');
  });
});
