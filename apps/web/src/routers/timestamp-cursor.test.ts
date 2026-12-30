import { describe, expect, it } from '@jest/globals';
import {
  TimestampCursorSchema,
  formatPgTimestampToUtcIso,
  parseTimestampCursor,
} from './timestamp-cursor';

const compositeCursor = '2026-06-01T12:00:00Z|00000000-0000-4000-8000-000000000001';

describe('timestamp cursor grammar', () => {
  it('accepts legacy and composite cursors', () => {
    expect(TimestampCursorSchema.safeParse('2026-06-01T12:00:00Z').success).toBe(true);
    expect(TimestampCursorSchema.safeParse('2024-02-29T23:59:59.123456Z').success).toBe(true);
    expect(TimestampCursorSchema.safeParse(compositeCursor).success).toBe(true);
  });

  it('rejects year zero, impossible dates, and invalid UUIDs with the pagination error', () => {
    for (const cursor of [
      '0000-01-01T00:00:00Z',
      '2026-02-31T00:00:00Z',
      '2026-06-01T12:00:00Z|not-a-uuid',
      '2026-06-01T12:00:00Z|not-a-valid-uuid',
    ]) {
      const result = TimestampCursorSchema.safeParse(cursor);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]?.message).toBe('Invalid pagination cursor');
      }
    }
  });

  it('parses valid cursors and returns null for malformed inputs', () => {
    expect(parseTimestampCursor('2026-06-01T12:00:00Z')).toEqual({
      kind: 'timestamp',
      timestamp: '2026-06-01T12:00:00Z',
    });
    expect(parseTimestampCursor(compositeCursor)).toEqual({
      kind: 'composite',
      timestamp: '2026-06-01T12:00:00Z',
      sessionId: '00000000-0000-4000-8000-000000000001',
    });
    expect(parseTimestampCursor('2026-06-01T12:00:00Z|not-a-uuid')).toBeNull();
    expect(parseTimestampCursor('not-a-timestamp')).toBeNull();
  });
});

describe('formatPgTimestampToUtcIso', () => {
  it('preserves microsecond precision and normalizes offsets', () => {
    const microseconds = formatPgTimestampToUtcIso('2026-06-01 14:00:00.123456+02');
    const halfHourOffset = formatPgTimestampToUtcIso('2026-06-01 06:30:00.000450-05:30');
    const compactOffset = formatPgTimestampToUtcIso('2026-06-01 14:00:00+0200');
    expect(microseconds).toBe('2026-06-01T12:00:00.123456Z');
    expect(halfHourOffset).toBe('2026-06-01T12:00:00.00045Z');
    expect(compactOffset).toBe('2026-06-01T12:00:00Z');
  });

  it('pads fractional seconds to minFractionDigits', () => {
    const wholeSecond = formatPgTimestampToUtcIso('2026-06-01 12:00:00+00');
    const padded = formatPgTimestampToUtcIso('2026-06-01 12:00:00+00', { minFractionDigits: 3 });
    const shortFraction = formatPgTimestampToUtcIso('2026-06-01 12:00:00.12+00', {
      minFractionDigits: 3,
    });
    expect(wholeSecond).toBe('2026-06-01T12:00:00Z');
    expect(padded).toBe('2026-06-01T12:00:00.000Z');
    expect(shortFraction).toBe('2026-06-01T12:00:00.120Z');
  });

  it('formats Date inputs with Date#toISOString', () => {
    const date = new Date('2026-06-01T12:00:00.123456Z');
    expect(formatPgTimestampToUtcIso(date)).toBe('2026-06-01T12:00:00.123Z');
  });
});
