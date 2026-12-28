import { describe, expect, it } from 'vitest';

import {
  exportIdFromUserDataExportObjectKey,
  USER_DATA_EXPORT_ARCHIVE_CONTENT_DISPOSITION,
  USER_DATA_EXPORT_ARCHIVE_CONTENT_TYPE,
  USER_DATA_EXPORT_ARCHIVE_FILENAME,
  USER_DATA_EXPORT_OBJECT_KEY_PREFIX,
  userDataExportObjectKey,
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
