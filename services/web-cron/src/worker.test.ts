import { describe, expect, it } from 'vitest';
import { scheduledJobs } from './worker';

const due = (iso: string) => scheduledJobs(Date.parse(iso)).map(({ job }) => job);

describe('the Web cron calendar', () => {
  it('runs Discord at its own nine-minute cadence without slipping to delivery time', () => {
    const scheduledAt = Date.parse('2026-01-02T00:09:00Z');
    expect(scheduledJobs(scheduledAt + 27_000)).toContainEqual({
      job: 'discord-gateway',
      scheduledAt,
    });
    expect(due('2026-01-02T00:10:00Z')).not.toContain('discord-gateway');
  });

  it('distinguishes the existing daily reset from first-of-month partition maintenance', () => {
    expect(due('2026-01-01T00:00:00Z')).toEqual(
      expect.arrayContaining(['oss-monthly-reset', 'usage-partition-maintenance'])
    );
    expect(due('2026-01-02T00:00:00Z')).toContain('oss-monthly-reset');
    expect(due('2026-01-02T00:00:00Z')).not.toContain('usage-partition-maintenance');
  });

  it('preserves the usage rollup offsets rather than rounding them to the quarter hour', () => {
    const minutes = Array.from({ length: 60 }, (_, minute) => minute).filter(minute =>
      scheduledJobs(Date.UTC(2026, 0, 2, 12, minute)).some(
        ({ job }) => job === 'usage-hourly-rollup'
      )
    );
    expect(minutes).toEqual([7, 22, 37, 52]);
  });
});
