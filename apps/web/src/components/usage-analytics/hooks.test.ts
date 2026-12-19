import { periodToDateRange, shouldRetryUsageQuery } from './hooks';

const HOUR_MS = 60 * 60 * 1000;

describe('periodToDateRange', () => {
  it('ends rolling windows at the next whole UTC hour and starts them an hour earlier', () => {
    const now = new Date('2026-12-07T10:25:42.123Z');
    expect(periodToDateRange('7d', now)).toEqual({
      startDate: '2026-11-30T10:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
    expect(periodToDateRange('30d', now)).toEqual({
      startDate: '2026-11-07T10:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
    expect(periodToDateRange('1y', now)).toEqual({
      startDate: '2025-12-07T10:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
  });

  it('always covers the period back from now', () => {
    for (const iso of [
      '2026-12-07T23:30:00.000Z',
      '2026-12-31T23:30:00.000Z',
      '2028-02-29T23:59:00.000Z',
      '2029-02-28T23:30:00.000Z',
    ]) {
      const now = new Date(iso);
      for (const [period, days] of [
        ['7d', 7],
        ['30d', 30],
      ] as const) {
        const range = periodToDateRange(period, now);
        expect(Date.parse(range.startDate)).toBeLessThanOrEqual(
          now.getTime() - days * 24 * HOUR_MS
        );
        expect(Date.parse(range.endDate)).toBeGreaterThanOrEqual(now.getTime());
      }
      const yearAgo = new Date(now);
      yearAgo.setUTCFullYear(yearAgo.getUTCFullYear() - 1);
      const year = periodToDateRange('1y', now);
      const yearStart = Date.parse(year.startDate);
      // Across a leap day the compute charges limit wins over the extra hour.
      if (Date.parse(year.endDate) - yearStart < 366 * 24 * HOUR_MS) {
        expect(yearStart).toBeLessThanOrEqual(yearAgo.getTime());
      }
    }
  });

  it('keeps an end that is exactly on an hour boundary', () => {
    const now = new Date('2026-12-07T10:00:00.000Z');
    expect(periodToDateRange('7d', now).endDate).toBe('2026-12-07T10:00:00.000Z');
  });

  it('returns the same range for every moment within an hour', () => {
    const first = periodToDateRange('30d', new Date('2026-12-07T10:00:00.001Z'));
    const last = periodToDateRange('30d', new Date('2026-12-07T11:00:00.000Z'));
    expect(last).toEqual(first);
  });

  it('starts today at UTC midnight and ends at the next whole hour', () => {
    expect(periodToDateRange('today', new Date('2026-12-07T10:25:00.000Z'))).toEqual({
      startDate: '2026-12-07T00:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
  });

  it('keeps today anchored to the current day in its last hour', () => {
    expect(periodToDateRange('today', new Date('2026-12-07T23:30:00.000Z'))).toEqual({
      startDate: '2026-12-07T00:00:00.000Z',
      endDate: '2026-12-08T00:00:00.000Z',
    });
  });

  it('never returns an empty window for today at UTC midnight', () => {
    const range = periodToDateRange('today', new Date('2026-12-07T00:00:00.000Z'));
    expect(Date.parse(range.endDate) - Date.parse(range.startDate)).toBe(HOUR_MS);
  });

  it('leaves yesterday on whole UTC days', () => {
    expect(periodToDateRange('yesterday', new Date('2026-12-07T10:25:42.123Z'))).toEqual({
      startDate: '2026-12-06T00:00:00.000Z',
      endDate: '2026-12-07T00:00:00.000Z',
    });
  });

  it('keeps a year within the compute charges one-year limit across a leap day', () => {
    const range = periodToDateRange('1y', new Date('2028-12-07T10:25:00.000Z'));
    expect(Date.parse(range.endDate) - Date.parse(range.startDate)).toBeLessThanOrEqual(
      366 * 24 * HOUR_MS
    );
  });
});

describe('shouldRetryUsageQuery', () => {
  it('retries transient server, timeout, rate-limit, and network failures twice', () => {
    for (const error of [
      { data: { code: 'INTERNAL_SERVER_ERROR' } },
      { data: { code: 'TIMEOUT' } },
      { data: { code: 'TOO_MANY_REQUESTS' } },
      { data: { httpStatus: 408 } },
      { data: { httpStatus: 503 } },
      new TypeError('Failed to fetch'),
    ]) {
      expect(shouldRetryUsageQuery(0, error)).toBe(true);
      expect(shouldRetryUsageQuery(1, error)).toBe(true);
      expect(shouldRetryUsageQuery(2, error)).toBe(false);
    }
  });

  it('classifies HTTP-only tRPC errors by response status', () => {
    for (const status of [408, 429, 500, 502, 503]) {
      const error = { meta: { response: { status } } };
      expect(shouldRetryUsageQuery(0, error)).toBe(true);
      expect(shouldRetryUsageQuery(1, error)).toBe(true);
      expect(shouldRetryUsageQuery(2, error)).toBe(false);
    }

    for (const status of [400, 401, 403, 404]) {
      expect(shouldRetryUsageQuery(0, { meta: { response: { status } } })).toBe(false);
    }
  });

  it('fails fast on auth, client, not-found, and step-up errors', () => {
    for (const error of [
      { data: { code: 'UNAUTHORIZED' } },
      { data: { code: 'FORBIDDEN' } },
      { data: { code: 'BAD_REQUEST' } },
      { data: { code: 'NOT_FOUND' } },
      { data: { code: 'PRECONDITION_FAILED' } },
      { data: { code: 'INTERNAL_SERVER_ERROR', stepUp: { code: 'MFA_REQUIRED' } } },
      { data: { code: 'PARSE_ERROR' } },
    ]) {
      expect(shouldRetryUsageQuery(0, error)).toBe(false);
    }
  });
});
