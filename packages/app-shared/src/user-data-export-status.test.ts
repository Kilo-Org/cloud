import { describe, expect, it } from 'vitest';

import { getUserDataExportDisplayStatus } from './user-data-export-status';

const NOW = new Date('2026-11-12T10:00:00Z');

function record(
  status: Parameters<typeof getUserDataExportDisplayStatus>[0]['status'],
  expiresAt: string | null
) {
  return { status, expiresAt };
}

describe('getUserDataExportDisplayStatus', () => {
  it('keeps a ready export ready before its deadline and without one', () => {
    expect(getUserDataExportDisplayStatus(record('ready', '2026-11-12T10:05:00Z'), NOW)).toBe(
      'ready'
    );
    expect(getUserDataExportDisplayStatus(record('ready', null), NOW)).toBe('ready');
  });

  it('shows a ready export as expired at or after its deadline', () => {
    expect(getUserDataExportDisplayStatus(record('ready', '2026-11-12T10:00:00Z'), NOW)).toBe(
      'expired'
    );
    expect(getUserDataExportDisplayStatus(record('ready', '2026-11-12T09:59:59Z'), NOW)).toBe(
      'expired'
    );
  });

  it.each(['', 'not-a-date', '2026-13-40T10:00:00Z'])(
    'treats an unparseable deadline %j as absent rather than expired',
    expiresAt => {
      expect(getUserDataExportDisplayStatus(record('ready', expiresAt), NOW)).toBe('ready');
    }
  );

  it('presents finalizing as processing and leaves other statuses unchanged', () => {
    expect(getUserDataExportDisplayStatus(record('finalizing', null), NOW)).toBe('processing');
    expect(getUserDataExportDisplayStatus(record('queued', null), NOW)).toBe('queued');
    expect(getUserDataExportDisplayStatus(record('processing', null), NOW)).toBe('processing');
    expect(getUserDataExportDisplayStatus(record('failed', null), NOW)).toBe('failed');
    expect(getUserDataExportDisplayStatus(record('expired', null), NOW)).toBe('expired');
  });
});
