/**
 * Caps applied when validating Review Memory proposal drafts (backend validation,
 * tRPC input limits, and mobile form inputs all share these bounds).
 */
export const REVIEW_MEMORY_PROPOSAL_LIMITS = {
  titleChars: 140,
  rationaleChars: 1_500,
  proposedMarkdownChars: 4_000,
  evidenceEventIds: 20,
} as const;
