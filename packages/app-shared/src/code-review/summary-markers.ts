/**
 * Canonical HTML comment markers used by code-review summary comments across
 * the GitHub publisher, web summary helpers, and council rendering.
 *
 * Marker values are persisted in real review comments, so they must remain
 * byte-for-byte stable. Parsing and sanitization regexes are derived from these
 * constants through the factory helpers below rather than restated as literals.
 */

/** Leading marker every Kilo review summary comment carries. */
export const REVIEW_SUMMARY_MARKER = '<!-- kilo-review -->';
/** Fixed subtype marker carried by the "summary not published" notice. */
export const REVIEW_SUMMARY_MISSING_MARKER = '<!-- kilo-review-summary-missing -->';
/** Marker carried by a comment recording a publication failure. */
export const REVIEW_SUMMARY_PUBLICATION_FAILURE_MARKER = '<!-- kilo-review-publication-failure -->';

/** Collapsed previous-review history block delimiters. */
export const REVIEW_SUMMARY_HISTORY_START = '<!-- kilo-review-history -->';
export const REVIEW_SUMMARY_HISTORY_END = '<!-- /kilo-review-history -->';
export const REVIEW_SUMMARY_HISTORY_ENTRY = '<!-- kilo-review-history-entry -->';

/** Code-owned Council Review verdict block delimiters. */
export const COUNCIL_VERDICT_BLOCK_START = '<!-- kilo-council-verdict:start -->';
export const COUNCIL_VERDICT_BLOCK_END = '<!-- kilo-council-verdict:end -->';

/** Backend footer markers (usage and review-guidance footers). */
export const USAGE_FOOTER_MARKER = '<!-- kilo-usage -->';
export const REVIEW_GUIDANCE_FOOTER_MARKER = '<!-- kilo-review-guidance -->';

export const REVIEW_SUMMARY_FOOTER_MARKERS = [
  USAGE_FOOTER_MARKER,
  REVIEW_GUIDANCE_FOOTER_MARKER,
] as const;

export const REVIEW_SUMMARY_HISTORY_BLOCK_DELIMITERS = [
  REVIEW_SUMMARY_HISTORY_START,
  REVIEW_SUMMARY_HISTORY_END,
] as const;

export const COUNCIL_VERDICT_BLOCK_DELIMITERS = [
  COUNCIL_VERDICT_BLOCK_START,
  COUNCIL_VERDICT_BLOCK_END,
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a complete previous-review history block. Returns a fresh RegExp so
 * callers never share `lastIndex` state across matches or replacements.
 */
export function createReviewHistoryBlockPattern(): RegExp {
  return new RegExp(
    `${escapeRegExp(REVIEW_SUMMARY_HISTORY_START)}[\\s\\S]*?${escapeRegExp(REVIEW_SUMMARY_HISTORY_END)}`,
    'g'
  );
}

/**
 * Matches a complete Council Review verdict block. Returns a fresh RegExp so
 * callers never share `lastIndex` state across matches or replacements.
 */
export function createCouncilVerdictBlockPattern(): RegExp {
  return new RegExp(
    `${escapeRegExp(COUNCIL_VERDICT_BLOCK_START)}[\\s\\S]*?${escapeRegExp(COUNCIL_VERDICT_BLOCK_END)}`,
    'g'
  );
}
