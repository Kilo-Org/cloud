import { describe, expect, it } from 'vitest';

import {
  exportIdFromUserDataExportObjectKey,
  getUserDataExportDisplayStatus,
  USER_DATA_EXPORT_ARCHIVE_CONTENT_DISPOSITION,
  USER_DATA_EXPORT_ARCHIVE_CONTENT_TYPE,
  USER_DATA_EXPORT_ARCHIVE_FILENAME,
  USER_DATA_EXPORT_OBJECT_KEY_PREFIX,
  userDataExportObjectKey,
  type UserDataExportStatus,
} from './user-data-export';

const EXPORT_ID = '00000000-0000-4000-8000-000000000001';
const withVersion = (id: string, version: string) => `${id.slice(0, 14)}${version}${id.slice(15)}`;
const withVariant = (id: string, variant: string) => `${id.slice(0, 19)}${variant}${id.slice(20)}`;

describe('user data export archive contract', () => {
  it('defines the canonical key layout, filename, content type, and disposition', () => {
    expect(USER_DATA_EXPORT_OBJECT_KEY_PREFIX).toBe('exports/');
    expect(USER_DATA_EXPORT_ARCHIVE_FILENAME).toBe('kilo-data-export.jsonl.gz');
    expect(USER_DATA_EXPORT_ARCHIVE_CONTENT_TYPE).toBe('application/gzip');
    expect(USER_DATA_EXPORT_ARCHIVE_CONTENT_DISPOSITION).toBe(
      'attachment; filename="kilo-data-export.jsonl.gz"'
    );
    expect(userDataExportObjectKey(EXPORT_ID)).toBe(
      `exports/${EXPORT_ID}/kilo-data-export.jsonl.gz`
    );
  });

  it('round-trips valid export ids from canonical keys case-insensitively', () => {
    const key = userDataExportObjectKey(EXPORT_ID);
    expect(exportIdFromUserDataExportObjectKey(key)).toBe(EXPORT_ID);
    expect(exportIdFromUserDataExportObjectKey(key.toUpperCase())).toBe(EXPORT_ID.toUpperCase());
  });

  it.each([
    ['wrong prefix', `archive/${EXPORT_ID}/kilo-data-export.jsonl.gz`],
    ['wrong filename', `exports/${EXPORT_ID}/other.jsonl.gz`],
    ['missing id segment', `exports/${EXPORT_ID}.jsonl.gz`],
    ['non-uuid id', 'exports/not-a-uuid/kilo-data-export.jsonl.gz'],
    ['invalid uuid version', `exports/${withVersion(EXPORT_ID, '0')}/kilo-data-export.jsonl.gz`],
    ['invalid uuid variant', `exports/${withVariant(EXPORT_ID, '7')}/kilo-data-export.jsonl.gz`],
    ['trailing path segment', `exports/${EXPORT_ID}/kilo-data-export.jsonl.gz/extra`],
  ])('rejects %s', (_label, value) => {
    expect(exportIdFromUserDataExportObjectKey(value)).toBeUndefined();
  });
});

describe('getUserDataExportDisplayStatus', () => {
  const now = new Date('2026-08-05T12:00:00.000Z');

  it.each([
    ['queued', 'queued'],
    ['processing', 'processing'],
    ['finalizing', 'processing'],
    ['ready', 'ready'],
    ['failed', 'failed'],
    ['expired', 'expired'],
  ] as const)('maps %s to %s', (status, expected) => {
    expect(getUserDataExportDisplayStatus({ status }, now)).toBe(expected);
  });

  it.each([
    ['future', '2026-08-05T12:00:01.000Z', 'ready'],
    ['at now', '2026-08-05T12:00:00.000Z', 'expired'],
    ['past', '2026-08-05T11:59:59.000Z', 'expired'],
    ['null', null, 'ready'],
    ['unparseable', 'not-a-date', 'ready'],
  ] as const)('maps ready with %s expiresAt to %s', (_label, expiresAt, expected) => {
    expect(getUserDataExportDisplayStatus({ status: 'ready', expiresAt }, now)).toBe(expected);
  });

  it('does not treat a non-ready status as expired', () => {
    const status: UserDataExportStatus = 'processing';
    expect(
      getUserDataExportDisplayStatus({ status, expiresAt: '2020-01-01T00:00:00.000Z' }, now)
    ).toBe('processing');
  });
});
