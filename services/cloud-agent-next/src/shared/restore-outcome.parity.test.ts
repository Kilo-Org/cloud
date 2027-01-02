import {
  buildRestoreIncompleteReport as buildCanonicalReport,
  MAX_RECORDED_SKIPPED_DIFFS as CANONICAL_MAX_RECORDED_SKIPPED_DIFFS,
  parseRestoreIncompleteMessage as parseCanonicalMessage,
  RESTORE_SKIP_REASON_WORDS as CANONICAL_REASON_WORDS,
  RESTORE_SKIP_REASONS as CANONICAL_REASONS,
  type RestoreDiffs,
} from '@kilocode/cloud-agent-sdk/restore-outcome';
import { describe, expect, it } from 'vitest';
import {
  buildRestoreIncompleteReport as buildMirrorReport,
  MAX_RECORDED_SKIPPED_DIFFS as MIRROR_MAX_RECORDED_SKIPPED_DIFFS,
  parseRestoreIncompleteMessage as parseMirrorMessage,
  RESTORE_SKIP_REASON_WORDS as MIRROR_REASON_WORDS,
  RESTORE_SKIP_REASONS as MIRROR_REASONS,
} from './restore-outcome.js';

const DIFF_CASES: RestoreDiffs[] = [
  { applied: 3, skipped: 0, total: 3, skippedDiffs: [] },
  {
    applied: 7,
    skipped: 3,
    total: 10,
    skippedDiffs: [
      { file: 'a.ts', reason: 'patch_apply_failed' },
      { file: 'b.ts', reason: 'patch_apply_failed' },
      { file: 'c.ts', reason: 'missing_content' },
    ],
  },
  { applied: 1, skipped: 2, total: 3 },
  {
    applied: 0,
    skipped: 4,
    total: 4,
    skippedDiffs: [
      { file: 'b.ts', reason: 'unlink_failed' },
      { file: 'a.ts', reason: 'write_failed' },
      { file: 'b.ts', reason: 'unlink_failed' },
      { file: 'a.ts', reason: 'unlink_failed' },
    ],
  },
  {
    applied: 0,
    skipped: 60,
    total: 60,
    skippedDiffs: Array.from({ length: 60 }, (_, index) => ({
      file: `src/file-${index}.ts`,
      reason: 'patch_apply_failed',
    })),
  },
  {
    applied: 0,
    skipped: 1,
    total: 1,
    skippedDiffs: [{ file: 'a.ts', reason: 'custom_reason' }],
  },
  {
    applied: 0,
    skipped: 200,
    total: 200,
    skippedDiffs: Array.from({ length: 100 }, (_, index) => ({
      file: `src/file-${index}.ts`,
      reason: 'outside_workspace',
    })),
  },
];

describe('restore-outcome mirror parity', () => {
  it('uses the same skip vocabulary, wording and record cap as the SDK contract', () => {
    expect(MIRROR_REASONS).toEqual(CANONICAL_REASONS);
    expect(MIRROR_REASON_WORDS).toEqual(CANONICAL_REASON_WORDS);
    expect(MIRROR_MAX_RECORDED_SKIPPED_DIFFS).toBe(CANONICAL_MAX_RECORDED_SKIPPED_DIFFS);
  });

  it('builds identical reports and parses them identically to the SDK contract', () => {
    for (const diffs of DIFF_CASES) {
      const canonical = buildCanonicalReport(diffs);
      const mirror = buildMirrorReport(diffs);
      expect(mirror).toEqual(canonical);
      if (canonical === undefined) continue;
      expect(parseMirrorMessage(canonical.message)).toEqual(
        parseCanonicalMessage(canonical.message)
      );
    }
    expect(parseMirrorMessage('Cloning repository')).toBeUndefined();
    expect(parseMirrorMessage('Cloning repository')).toEqual(
      parseCanonicalMessage('Cloning repository')
    );
    const periodless = 'Session restore incomplete: 2 of 3 files were not restored (unknown)';
    expect(parseCanonicalMessage(periodless)).toEqual({
      skipped: 2,
      total: 3,
      reasons: [{ kind: 'unknown', phrase: 'unknown' }],
      listedPaths: '',
      omittedPaths: 0,
    });
    expect(parseMirrorMessage(periodless)).toEqual(parseCanonicalMessage(periodless));
  });

  it('parses every reason phrase to the same structured code', () => {
    const message = `Session restore incomplete: 6 of 6 files were not restored (${CANONICAL_REASONS.map(
      reason => CANONICAL_REASON_WORDS[reason]
    ).join(', ')}).`;
    const parsed = parseCanonicalMessage(message);
    expect(parsed?.reasons).toEqual(CANONICAL_REASONS.map(reason => ({ kind: 'known', reason })));
    expect(parseMirrorMessage(message)).toEqual(parsed);
  });
});
