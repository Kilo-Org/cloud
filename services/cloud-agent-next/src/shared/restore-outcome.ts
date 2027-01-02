/**
 * Standalone mirror of the canonical restore-outcome contract in
 * `@kilocode/cloud-agent-sdk`. The isolated wrapper build copies only
 * `src/shared` and `wrapper` and cannot import workspace packages, so this
 * module must remain behavior-identical to the SDK module. A parity test
 * compares vocabulary, builder output, and parser output.
 */

export const RESTORE_SKIP_REASONS = [
  'patch_apply_failed',
  'outside_workspace',
  'missing_content',
  'unlink_failed',
  'write_failed',
  'index_reset_failed',
] as const;

export type RestoreSkipReason = (typeof RESTORE_SKIP_REASONS)[number];

/** A recorded skip for a reason the wrapper itself produces. */
export type RestoreDiffSkip = { file: string; reason: RestoreSkipReason };

/**
 * A skip record as it crosses the wrapper boundary: reasons are kept as strings
 * so mixed-version wrappers with a newer vocabulary still pass through.
 */
export type RestoreSkipRecord = { file: string; reason: string };

/** Diff totals for a restore, including the optional bounded skip records. */
export type RestoreDiffs = {
  applied: number;
  skipped: number;
  total: number;
  skippedDiffs?: RestoreSkipRecord[];
};

/**
 * The wrapper retains at most this many skip records, bounding the
 * session-ready ingest frame. `skipped` keeps the true count.
 */
export const MAX_RECORDED_SKIPPED_DIFFS = 100;

export type RestoreIncompleteReport = {
  applied: number;
  skipped: number;
  total: number;
  /** Distinct named reasons, first-seen order. */
  reasons: string[];
  /** Affected workspace-relative paths, first-seen order, capped at 50. */
  paths: string[];
  /** Distinct affected paths beyond the cap, omitted from `paths`. */
  omittedPaths: number;
  message: string;
};

/** Paths listed in `message`/`paths` before the remainder is summarised. */
const MAX_REPORTED_PATHS = 50;

export const RESTORE_SKIP_REASON_WORDS: Record<RestoreSkipReason, string> = {
  patch_apply_failed: 'the patch did not apply',
  outside_workspace: 'the path is outside the workspace',
  missing_content: 'the snapshot carried no content for the file',
  index_reset_failed: 'the index could not be reset after a failed apply',
  unlink_failed: 'the file could not be removed',
  write_failed: 'the file could not be written',
};

/** Human-readable wording for a skip reason; unknown reasons pass through verbatim. */
function describeReason(reason: string): string {
  return (RESTORE_SKIP_REASON_WORDS as Readonly<Record<string, string>>)[reason] ?? reason;
}

/**
 * Build the named incomplete-restore report, or `undefined` when every diff
 * applied. A missing `skippedDiffs` record (an older wrapper) reports the
 * reason as `unknown` rather than dropping the fact that the restore is short.
 */
export function buildRestoreIncompleteReport(
  diffs: RestoreDiffs
): RestoreIncompleteReport | undefined {
  if (diffs.skipped === 0) return undefined;

  const retainedDiffs = diffs.skippedDiffs ?? [];
  const reasons: string[] = [];
  const paths: string[] = [];
  for (const entry of retainedDiffs) {
    const reason =
      typeof entry?.reason === 'string' && entry.reason.length > 0 ? entry.reason : 'unknown';
    if (!reasons.includes(reason)) reasons.push(reason);
    const file = typeof entry?.file === 'string' ? entry.file : '';
    if (file.length > 0 && !paths.includes(file)) paths.push(file);
  }
  if (reasons.length === 0) reasons.push('unknown');

  // The wrapper bounds the records it retains, so a shorter record list than
  // `skipped` means the cap dropped records. The remainder must then come from
  // the true total: restore diffs are deduplicated by file, so `skipped` is the
  // number of distinct skipped paths. Deriving it from the retained records
  // instead would understate how many paths the report omitted.
  const recordsCapped = retainedDiffs.length < diffs.skipped;
  const distinctPaths = recordsCapped ? diffs.skipped : paths.length;
  const listedPaths = paths.slice(0, MAX_REPORTED_PATHS);
  const omittedPaths = Math.max(0, distinctPaths - listedPaths.length);
  const missing =
    listedPaths.length > 0
      ? ` Missing: ${listedPaths.join(', ')}${omittedPaths > 0 ? ` and ${omittedPaths} more` : ''}`
      : '';
  const message = `Session restore incomplete: ${diffs.skipped} of ${diffs.total} files were not restored (${reasons
    .map(describeReason)
    .join(', ')}).${missing}`;

  return {
    applied: diffs.applied,
    skipped: diffs.skipped,
    total: diffs.total,
    reasons,
    paths: listedPaths,
    omittedPaths,
    message,
  };
}

/** A parsed reason, keeping unknown phrases so clients can fall back generically. */
export type ParsedRestoreSkipReason =
  | { kind: 'known'; reason: RestoreSkipReason }
  | { kind: 'unknown'; phrase: string };

/** Structured form of a restore-incomplete message, independent of locale. */
export type ParsedRestoreIncompleteReport = {
  skipped: number;
  total: number;
  reasons: ParsedRestoreSkipReason[];
  /** Listed paths text, before any `and N more` summary. */
  listedPaths: string;
  /** Paths counted in the `and N more` summary, zero when none. */
  omittedPaths: number;
};

const RESTORE_REPORT_PATTERN =
  /^Session restore incomplete: (\d+) of (\d+) files were not restored \(([^)]*)\)\.?(?: Missing: (.*))?$/u;
const RESTORE_MORE_PATTERN = /^(.*) and (\d+) more$/u;

const REASON_BY_WORD = new Map<string, RestoreSkipReason>(
  (Object.entries(RESTORE_SKIP_REASON_WORDS) as [RestoreSkipReason, string][]).map(
    ([reason, wording]) => [wording, reason]
  )
);

/**
 * Parse the named incomplete-restore message into structured counts, reason
 * codes and path text. Unknown reason phrases are preserved for a generic
 * client fallback; returns `undefined` for any other message.
 */
export function parseRestoreIncompleteMessage(
  message: string
): ParsedRestoreIncompleteReport | undefined {
  const match = RESTORE_REPORT_PATTERN.exec(message);
  if (!match) return undefined;
  const reasons: ParsedRestoreSkipReason[] = (match[3] ?? '').split(', ').map(phrase => {
    const reason = REASON_BY_WORD.get(phrase);
    return reason === undefined ? { kind: 'unknown', phrase } : { kind: 'known', reason };
  });
  const missing = match[4];
  let listedPaths = '';
  let omittedPaths = 0;
  if (missing !== undefined && missing.length > 0) {
    const more = RESTORE_MORE_PATTERN.exec(missing);
    if (more === null) {
      listedPaths = missing;
    } else {
      listedPaths = more[1] ?? '';
      omittedPaths = Number(more[2] ?? '0');
    }
  }
  return {
    skipped: Number(match[1] ?? '0'),
    total: Number(match[2] ?? '0'),
    reasons,
    listedPaths,
    omittedPaths,
  };
}
