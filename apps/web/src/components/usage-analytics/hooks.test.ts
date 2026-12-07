import { periodToDateRange } from './hooks';

const HOUR_MS = 60 * 60 * 1000;

describe('periodToDateRange', () => {
  it('ends rolling windows at the next whole UTC hour', () => {
    const now = new Date('2026-12-07T10:25:42.123Z');
    expect(periodToDateRange('7d', now)).toEqual({
      startDate: '2026-11-30T11:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
    expect(periodToDateRange('30d', now)).toEqual({
      startDate: '2026-11-07T11:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
    expect(periodToDateRange('1y', now)).toEqual({
      startDate: '2025-12-07T11:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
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
