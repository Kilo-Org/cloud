import { afterEach, describe, expect, it } from '@jest/globals';
import { sidebarUpdatedSince } from './sidebar-queries';

const originalTimezone = process.env.TZ;

afterEach(() => {
  if (originalTimezone === undefined) delete process.env.TZ;
  else process.env.TZ = originalTimezone;
});

describe('sidebarUpdatedSince', () => {
  it('computes the same UTC cutoff in any local timezone', () => {
    const now = new Date('2026-12-30T07:30:00.000Z');

    process.env.TZ = 'UTC';
    const utc = sidebarUpdatedSince(now);

    process.env.TZ = 'America/Los_Angeles';
    const losAngeles = sidebarUpdatedSince(now);

    expect(utc).toBe('2026-12-25T00:00:00.000Z');
    expect(losAngeles).toBe(utc);
  });
});
