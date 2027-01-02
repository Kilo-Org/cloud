import {
  buildRestoreIncompleteReport,
  parseRestoreIncompleteMessage,
  RESTORE_SKIP_REASON_WORDS,
  RESTORE_SKIP_REASONS,
} from './restore-outcome';

describe('restore outcome contract', () => {
  it('builds a report that parses back to structured reasons, counts and paths', () => {
    const report = buildRestoreIncompleteReport({
      applied: 7,
      skipped: 3,
      total: 10,
      skippedDiffs: [
        { file: 'a.ts', reason: 'patch_apply_failed' },
        { file: 'b.ts', reason: 'patch_apply_failed' },
        { file: 'c.ts', reason: 'missing_content' },
      ],
    });

    expect(report?.message).toBe(
      'Session restore incomplete: 3 of 10 files were not restored (the patch did not apply, the snapshot carried no content for the file). Missing: a.ts, b.ts, c.ts'
    );
    expect(parseRestoreIncompleteMessage(report?.message ?? '')).toEqual({
      skipped: 3,
      total: 10,
      reasons: [
        { kind: 'known', reason: 'patch_apply_failed' },
        { kind: 'known', reason: 'missing_content' },
      ],
      listedPaths: 'a.ts, b.ts, c.ts',
      omittedPaths: 0,
    });
  });

  it('parses a capped summary and preserves unknown reason phrases', () => {
    const parsed = parseRestoreIncompleteMessage(
      'Session restore incomplete: 12 of 20 files were not restored (the path is outside the workspace, binary file). Missing: a.ts, b.ts and 10 more'
    );

    expect(parsed).toEqual({
      skipped: 12,
      total: 20,
      reasons: [
        { kind: 'known', reason: 'outside_workspace' },
        { kind: 'unknown', phrase: 'binary file' },
      ],
      listedPaths: 'a.ts, b.ts',
      omittedPaths: 10,
    });
  });

  it('parses the legacy unknown-reason report and rejects other messages', () => {
    expect(
      parseRestoreIncompleteMessage(
        'Session restore incomplete: 2 of 3 files were not restored (unknown).'
      )
    ).toEqual({
      skipped: 2,
      total: 3,
      reasons: [{ kind: 'unknown', phrase: 'unknown' }],
      listedPaths: '',
      omittedPaths: 0,
    });
    expect(parseRestoreIncompleteMessage('Cloning repository')).toBeUndefined();
  });

  it('keeps every reason phrase distinct and mapped to a code', () => {
    expect(Object.keys(RESTORE_SKIP_REASON_WORDS).sort()).toEqual([...RESTORE_SKIP_REASONS].sort());
    for (const reason of RESTORE_SKIP_REASONS) {
      const parsed = parseRestoreIncompleteMessage(
        `Session restore incomplete: 1 of 1 files were not restored (${RESTORE_SKIP_REASON_WORDS[reason]}).`
      );
      expect(parsed?.reasons).toEqual([{ kind: 'known', reason }]);
    }
  });
});
