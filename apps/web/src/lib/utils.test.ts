import {
  assertNotNullish,
  toNonNullish,
  formatIsoDateString_UsaDateOnlyFormat,
  formatIsoHourString_UsaHourFormat,
  formatIsoDateTime_UsaDateHourFormat,
  formatIsoDateTime_IsoOrderNoSeconds,
  formatDate,
  formatLargeNumber,
  isDateOnlyString,
  isValidUUID,
  toURLSearchParams,
} from './utils';
import { createUsageId } from '@kilocode/worker-utils/usage-id';

describe('assertNotNull', () => {
  it('should not throw when value is not null or undefined', () => {
    expect(() => assertNotNullish('hello world')).not.toThrow();
    expect(() => assertNotNullish(42)).not.toThrow();
    expect(() => assertNotNullish({ key: 'value' })).not.toThrow();
    expect(() => assertNotNullish([1, 2, 3])).not.toThrow();
    expect(() => assertNotNullish(0)).not.toThrow();
    expect(() => assertNotNullish('')).not.toThrow();
    expect(() => assertNotNullish(false)).not.toThrow();
  });

  it('should throw a custom error message when provided', () => {
    expect(() => assertNotNullish(undefined)).toThrow('Value must not be null or undefined');
    expect(() => assertNotNullish(null)).toThrow('Value must not be null or undefined');
    const customMessage = 'Custom error message';
    expect(() => assertNotNullish(null, customMessage)).toThrow(customMessage);
    expect(() => assertNotNullish(undefined, customMessage)).toThrow(customMessage);
  });
});

describe('isDateOnlyString', () => {
  it('accepts YYYY-MM-DD strings', () => {
    expect(isDateOnlyString('2026-04-21')).toBe(true);
    expect(isDateOnlyString('1999-12-31')).toBe(true);
    expect(isDateOnlyString('2026-01-01')).toBe(true);
  });

  it('rejects strings with a time component', () => {
    expect(isDateOnlyString('2026-04-21T00:00:00Z')).toBe(false);
    expect(isDateOnlyString('2026-04-21 13:00:00+00')).toBe(false);
    expect(isDateOnlyString('2026-04-21T13:00:00.000Z')).toBe(false);
  });

  it('rejects malformed date-like strings', () => {
    expect(isDateOnlyString('2026-04')).toBe(false);
    expect(isDateOnlyString('04-21-2026')).toBe(false);
    expect(isDateOnlyString('2026/04/21')).toBe(false);
    expect(isDateOnlyString('2026-4-21')).toBe(false);
    expect(isDateOnlyString('')).toBe(false);
  });

  it('rejects non-string values', () => {
    expect(isDateOnlyString(null)).toBe(false);
    expect(isDateOnlyString(undefined)).toBe(false);
    expect(isDateOnlyString(20260421)).toBe(false);
    expect(isDateOnlyString(new Date())).toBe(false);
    expect(isDateOnlyString({})).toBe(false);
  });
});

describe('formatIsoDateString_UsaDateOnlyFormat', () => {
  it('returns em-dash for null input', () => {
    expect(formatIsoDateString_UsaDateOnlyFormat(null)).toBe('—');
  });

  it('returns em-dash for empty string', () => {
    expect(formatIsoDateString_UsaDateOnlyFormat('')).toBe('—');
  });

  it('formats a date-only string as the UTC calendar day', () => {
    // Regression: a viewer west of UTC would otherwise see "2026-04-21"
    // re-labeled as "Apr 20" because new Date("YYYY-MM-DD") parses as UTC
    // midnight and toLocaleDateString() shifts to local TZ. We force UTC
    // formatting for date-only inputs, so the displayed day must be 21.
    const formatted = formatIsoDateString_UsaDateOnlyFormat('2026-04-21');
    const utcOracle = new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(new Date('2026-04-21'));
    expect(formatted).toBe(utcOracle);
    // Sanity assertion that's TZ-agnostic: the UTC day for "2026-04-21" is 21.
    expect(formatted).toContain('Apr');
    expect(formatted).toContain('21');
    expect(formatted).toContain('2026');
  });

  it('formats a full ISO datetime in the viewer local TZ (unchanged behavior)', () => {
    // Full ISO datetimes represent an instant in time (e.g. subscription
    // refill timestamps, DB created_at). Local-TZ rendering is intentional
    // and must not regress.
    const input = '2026-04-21T13:00:00.000Z';
    const expected = new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(new Date(input));
    expect(formatIsoDateString_UsaDateOnlyFormat(input)).toBe(expected);
  });

  it('formats Date object input in the viewer local TZ (unchanged behavior)', () => {
    const date = new Date('2026-04-21T12:00:00.000Z');
    const expected = new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(date);
    expect(formatIsoDateString_UsaDateOnlyFormat(date)).toBe(expected);
  });

  it('returns em-dash for malformed string inputs', () => {
    // Regression: previously fell through to toLocaleDateString which emits
    // the literal "Invalid Date" for malformed inputs.
    expect(formatIsoDateString_UsaDateOnlyFormat('not-a-date')).toBe('—');
    expect(formatIsoDateString_UsaDateOnlyFormat('2026-13-45')).toBe('—');
  });

  it('returns em-dash for an Invalid Date object', () => {
    expect(formatIsoDateString_UsaDateOnlyFormat(new Date('invalid'))).toBe('—');
  });
});

describe('formatIsoHourString_UsaHourFormat and formatIsoDateTime_UsaDateHourFormat', () => {
  it('formats a local datetime as a US hour', () => {
    const date = new Date(2026, 3, 24, 10, 0);
    expect(formatIsoHourString_UsaHourFormat(date)).toBe('10 AM');
  });

  it('formats a local datetime as "MMM d, h a"', () => {
    const date = new Date(2026, 3, 24, 10, 0);
    expect(formatIsoDateTime_UsaDateHourFormat(date)).toBe('Apr 24, 10 AM');
  });

  it('returns em-dash for null and malformed input', () => {
    expect(formatIsoHourString_UsaHourFormat(null)).toBe('—');
    expect(formatIsoHourString_UsaHourFormat('not-a-date')).toBe('—');
    expect(formatIsoDateTime_UsaDateHourFormat(null)).toBe('—');
    expect(formatIsoDateTime_UsaDateHourFormat('not-a-date')).toBe('—');
  });
});

describe('date formatter reuse', () => {
  it('does not construct Date locale formatters per call', () => {
    // Regression: these helpers previously delegated to toLocaleDateString /
    // toLocaleTimeString, rebuilding an Intl.DateTimeFormat on every call.
    const localDateSpy = jest.spyOn(Date.prototype, 'toLocaleDateString');
    const localTimeSpy = jest.spyOn(Date.prototype, 'toLocaleTimeString');
    try {
      const date = new Date(2026, 3, 24, 10, 0);
      formatDate(date.getTime() / 1000);
      formatIsoDateString_UsaDateOnlyFormat('2026-04-21');
      formatIsoDateString_UsaDateOnlyFormat('2026-04-21T13:00:00.000Z');
      formatIsoHourString_UsaHourFormat(date);
      formatIsoDateTime_UsaDateHourFormat(date);
      expect(localDateSpy).not.toHaveBeenCalled();
      expect(localTimeSpy).not.toHaveBeenCalled();
    } finally {
      localDateSpy.mockRestore();
      localTimeSpy.mockRestore();
    }
  });
});

describe('formatIsoDateTime_IsoOrderNoSeconds', () => {
  it('returns em-dash for a malformed string', () => {
    expect(formatIsoDateTime_IsoOrderNoSeconds('not-a-date')).toBe('—');
  });

  it('returns em-dash for null input', () => {
    expect(formatIsoDateTime_IsoOrderNoSeconds(null)).toBe('—');
  });

  it('formats a local Date as YYYY-MM-DD HH:mm', () => {
    // Local components keep the assertion independent of the runner time zone.
    const date = new Date(2026, 3, 21, 13, 5);
    expect(formatIsoDateTime_IsoOrderNoSeconds(date)).toBe('2026-04-21 13:05');
  });
});

describe('requireNotNull', () => {
  it('should throw an error when value is null or undefined', () => {
    expect(() => toNonNullish(null)).toThrow('Value must not be null or undefined');
    expect(() => toNonNullish(undefined)).toThrow('Value must not be null or undefined');
    expect(() => toNonNullish(null, 'FOO')).toThrow('FOO');
    expect(() => toNonNullish(undefined, 'FOO')).toThrow('FOO');
  });
});

describe('formatDate', () => {
  it('formats a Unix timestamp in seconds as a US date', () => {
    // Local construction keeps the assertion independent of the runner time zone.
    const timestamp = new Date(2026, 3, 21, 13, 5).getTime() / 1000;
    expect(formatDate(timestamp)).toBe('4/21/2026');
  });
});

describe('formatLargeNumber', () => {
  it('groups a count below one million', () => {
    expect(formatLargeNumber(742318)).toBe('742,318');
    expect(formatLargeNumber(999999)).toBe('999,999');
  });

  it('uses the pinned locale magnitude words at or above one million', () => {
    expect(formatLargeNumber(1_811_400)).toBe('1.8 million');
    expect(formatLargeNumber(2_500_000_000)).toBe('2.5 billion');
  });

  it('uses the short magnitude units when shortened', () => {
    expect(formatLargeNumber(1_811_400, true)).toBe('1.8M');
    expect(formatLargeNumber(2_500_000_000, true)).toBe('2.5B');
  });
});

describe('isValidUUID', () => {
  it.each([
    ['v1', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'],
    ['v4', '550e8400-e29b-41d4-a716-446655440000'],
    ['v5', '886313e1-3b8a-5372-9b90-0c9aee199e5d'],
    ['v6', '1ef21d2f-1207-6660-8c4f-419efbd44d48'],
    ['v7', '018f4b3a-7c1e-7a5b-9d2e-3f4a5b6c7d8e'],
    ['v8', '320c3d4d-cc00-875b-8ec9-32d5f69181c0'],
  ])('accepts a %s id', (_version, id) => {
    expect(isValidUUID(id)).toBe(true);
  });

  it('accepts an id minted by createUsageId', () => {
    expect(isValidUUID(createUsageId())).toBe(true);
  });

  it('accepts uppercase ids', () => {
    expect(isValidUUID('018F4B3A-7C1E-7A5B-9D2E-3F4A5B6C7D8E')).toBe(true);
  });

  it.each([
    ['version 0', '018f4b3a-7c1e-0a5b-9d2e-3f4a5b6c7d8e'],
    ['version 9', '018f4b3a-7c1e-9a5b-9d2e-3f4a5b6c7d8e'],
    ['an invalid variant', '018f4b3a-7c1e-7a5b-1d2e-3f4a5b6c7d8e'],
    ['a short id', '018f4b3a-7c1e-7a5b-9d2e'],
    ['a non-hex id', '018f4b3a-7c1e-7a5b-9d2e-3f4a5b6c7dzz'],
    ['a name', 'Acme Corp'],
  ])('rejects %s', (_label, id) => {
    expect(isValidUUID(id)).toBe(false);
  });
});

describe('toURLSearchParams', () => {
  it('returns empty params for undefined input', () => {
    expect(toURLSearchParams(undefined).toString()).toBe('');
  });

  it('skips undefined values while preserving empty strings', () => {
    const params = toURLSearchParams({ empty: '', missing: undefined });
    expect(params.toString()).toBe('empty=');
  });

  it('sets single string values', () => {
    const params = toURLSearchParams({ view: 'all', q: 'acme corp' });
    expect(params.get('view')).toBe('all');
    expect(params.get('q')).toBe('acme corp');
  });

  it('appends repeated array values in order, including duplicates and empty strings', () => {
    const params = toURLSearchParams({ tag: ['a', '', 'a', 'b'] });
    expect(params.getAll('tag')).toEqual(['a', '', 'a', 'b']);
  });
});
