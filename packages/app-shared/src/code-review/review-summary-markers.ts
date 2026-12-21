// Single source of truth for the HTML comment markers that identify Kilo code
// review summary comments and their reserved blocks. Publishers, sanitizers,
// formatters, lookup/verification layers, and council helpers all consume these
// constants so a marker change cannot desynchronize any one layer.
//
// Values are persisted in existing review comments; keep them byte-for-byte
// stable and re-export existing public names from their current modules.

/** Leading marker every Kilo review summary comment carries. */
export const KILO_REVIEW_SUMMARY_MARKER = '<!-- kilo-review -->';

/** Marker on the notice published when a review summary could not be published. */
export const KILO_REVIEW_PUBLICATION_FAILURE_MARKER = '<!-- kilo-review-publication-failure -->';

/** Fixed subtype marker on the "summary not published" notice. */
export const KILO_REVIEW_SUMMARY_MISSING_MARKER = '<!-- kilo-review-summary-missing -->';

/** Delimiters for the collapsed previous-review history block. */
export const KILO_REVIEW_HISTORY_START = '<!-- kilo-review-history -->';
export const KILO_REVIEW_HISTORY_END = '<!-- /kilo-review-history -->';
export const KILO_REVIEW_HISTORY_ENTRY = '<!-- kilo-review-history-entry -->';

/** Delimiters for the code-owned Council Review section. */
export const KILO_COUNCIL_VERDICT_START = '<!-- kilo-council-verdict:start -->';
export const KILO_COUNCIL_VERDICT_END = '<!-- kilo-council-verdict:end -->';

/** Opt-in footer markers appended to a review summary comment. */
export const KILO_USAGE_FOOTER_MARKER = '<!-- kilo-usage -->';
export const KILO_REVIEW_GUIDANCE_MARKER = '<!-- kilo-review-guidance -->';
