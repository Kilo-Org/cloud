/**
 * Runtime-neutral contract for the incomplete-restore report: the wrapper
 * emits this vocabulary and message grammar, and clients parse it back into
 * structured fields. Keep it free of workspace imports so it can be mirrored
 * by the isolated wrapper bundle.
 */

export const RESTORE_INCOMPLETE_LABEL = 'Session restore incomplete';

export const RESTORE_SKIP_REASONS = [
  'patch_apply_failed',
  'outside_workspace',
  'missing_content',
  'unlink_failed',
  'write_failed',
  'index_reset_failed',
] as const;

export type RestoreSkipReason = (typeof RESTORE_SKIP_REASONS)[number];

export const RESTORE_SKIP_REASON_WORDS: Record<RestoreSkipReason, string> = {
  patch_apply_failed: 'the patch did not apply',
  outside_workspace: 'the path is outside the workspace',
  missing_content: 'the snapshot carried no content for the file',
  index_reset_failed: 'the index could not be reset after a failed apply',
  unlink_failed: 'the file could not be removed',
  write_failed: 'the file could not be written',
};

export type ParsedRestoreIncompleteReport = {
  skipped: number;
  total: number;
  /** Known skip reasons; `null` marks a phrase this contract does not know. */
  reasons: Array<RestoreSkipReason | null>;
  missing: { paths: string; omitted?: number } | undefined;
};

const REASON_BY_WORD: ReadonlyMap<string, RestoreSkipReason> = new Map(
  RESTORE_SKIP_REASONS.map(reason => [RESTORE_SKIP_REASON_WORDS[reason], reason])
);

const RESTORE_REPORT_PATTERN = new RegExp(
  `^${RESTORE_INCOMPLETE_LABEL}: (\\d+) of (\\d+) files were not restored \\(([^)]*)\\)\\.?` +
    '(?: Missing: (.*))?$',
  'u'
);
const RESTORE_MORE_PATTERN = /^(.*) and (\d+) more$/u;

/**
 * Parse the wrapper's incomplete-restore message. Unknown reason phrases are
 * preserved as `null` entries so callers can fall back to generic copy without
 * dropping the rest of the report.
 */
export function parseRestoreIncompleteMessage(
  message: string
): ParsedRestoreIncompleteReport | undefined {
  const match = RESTORE_REPORT_PATTERN.exec(message);
  if (!match) return undefined;

  const reasons = (match[3] ?? '').split(', ').map(phrase => REASON_BY_WORD.get(phrase) ?? null);
  const missingText = match[4];
  let missing: ParsedRestoreIncompleteReport['missing'];
  if (missingText !== undefined && missingText.length > 0) {
    const more = RESTORE_MORE_PATTERN.exec(missingText);
    missing =
      more === null ? { paths: missingText } : { paths: more[1] ?? '', omitted: Number(more[2]) };
  }

  return {
    skipped: Number(match[1]),
    total: Number(match[2]),
    reasons,
    missing,
  };
}
