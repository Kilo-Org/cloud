import {
  parseRestoreIncompleteMessage,
  RESTORE_INCOMPLETE_LABEL as SDK_RESTORE_INCOMPLETE_LABEL,
  RESTORE_SKIP_REASONS as SDK_RESTORE_SKIP_REASONS,
  RESTORE_SKIP_REASON_WORDS as SDK_RESTORE_SKIP_REASON_WORDS,
} from '@kilocode/cloud-agent-sdk/restore-outcome';
import { describe, expect, it } from 'vitest';

import { RESTORE_INCOMPLETE_LABEL } from '../../wrapper/src/restore-incomplete.js';
import {
  buildRestoreIncompleteReport,
  RESTORE_SKIP_REASONS,
  RESTORE_SKIP_REASON_WORDS,
} from '../../wrapper/src/restore-outcome.js';

describe('restore outcome parity', () => {
  it('keeps the wrapper vocabulary and label equal to the SDK contract', () => {
    expect(RESTORE_SKIP_REASONS).toEqual(SDK_RESTORE_SKIP_REASONS);
    expect(RESTORE_SKIP_REASON_WORDS).toEqual(SDK_RESTORE_SKIP_REASON_WORDS);
    expect(RESTORE_INCOMPLETE_LABEL).toBe(SDK_RESTORE_INCOMPLETE_LABEL);
  });

  it('round-trips the wrapper report through the SDK parser', () => {
    const report = buildRestoreIncompleteReport({
      applied: 3,
      skipped: 2,
      total: 5,
      skippedDiffs: [
        { file: 'a.ts', reason: 'patch_apply_failed' },
        { file: 'b.ts', reason: 'write_failed' },
      ],
    });

    expect(report).toBeDefined();
    expect(parseRestoreIncompleteMessage(report?.message ?? '')).toEqual({
      skipped: 2,
      total: 5,
      reasons: ['patch_apply_failed', 'write_failed'],
      missing: { paths: 'a.ts, b.ts' },
    });
  });

  it('parses capped paths and unknown future reasons without dropping the report', () => {
    const report = buildRestoreIncompleteReport({
      applied: 10,
      skipped: 12,
      total: 22,
      skippedDiffs: [
        { file: 'a.ts', reason: 'future_reason' },
        { file: 'b.ts', reason: 'outside_workspace' },
      ],
    });

    expect(report).toBeDefined();
    expect(parseRestoreIncompleteMessage(report?.message ?? '')).toEqual({
      skipped: 12,
      total: 22,
      reasons: [null, 'outside_workspace'],
      missing: { paths: 'a.ts, b.ts', omitted: 10 },
    });
  });
});
