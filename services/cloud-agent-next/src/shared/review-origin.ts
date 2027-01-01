/** Origin of the live Code Reviewer sessions. */
export const CODE_REVIEW_ORIGIN = 'code-review';
/** Origin of the sealed, read-only Code Review Eval replay sessions. */
export const CODE_REVIEW_REPLAY_ORIGIN = 'code-review-replay';

/**
 * The one canonical answer to whether an origin is an unattended, read-only
 * review run. These sessions reject every permission prompt and question,
 * disable project configuration and external skills, and use a read-only
 * command guard. Live code review owns billing, SCM credentials and the review
 * publisher; replay runs with no SCM grant and a wrapper-owned capture MCP.
 */
export function isUnattendedReadOnlyReviewOrigin(origin: string | undefined): boolean {
  return origin === CODE_REVIEW_ORIGIN || origin === CODE_REVIEW_REPLAY_ORIGIN;
}

/** Whether the origin is the internal eval replay origin. */
export function isCodeReviewReplayOrigin(origin: string | undefined): boolean {
  return origin === CODE_REVIEW_REPLAY_ORIGIN;
}
