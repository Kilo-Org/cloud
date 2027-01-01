/**
 * The rule the provider CLI and the review wrapper use to recognise a Bitbucket
 * Code Review Summary body.
 *
 * The CLI uses it to find the durable summary (its duplicate-create fence and
 * its update scope), and the wrapper uses it to decide whether a completed write
 * published the summary. Both must accept the same bodies, so the rule lives
 * here rather than in either caller. This is a locally resolvable mirror of the
 * canonical `@kilocode/worker-utils` contract, guarded by a parity test, so a
 * change to either copy must be kept in sync.
 */
export const BITBUCKET_SUMMARY_HEADING = '## Code Review Summary';

/** Maximum number of Bitbucket comment pages a summary scan reads. */
export const BITBUCKET_MAX_COMMENT_PAGES = 50;

/** Maximum number of Bitbucket comments a summary scan reads. */
export const BITBUCKET_MAX_COMMENTS = 1000;

/**
 * The Bitbucket `user.kind` value of the account a workspace access token acts
 * as. It is the only authorship a workspace access token exposes, because
 * `/2.0/user` answers 403 for that credential type.
 */
export const BITBUCKET_SUMMARY_AUTHOR_KIND = 'workspace_access_token';

/**
 * The marker older Bitbucket summaries carry instead of the heading. Bitbucket
 * renders HTML comments visibly, so new summaries never add it, but an older
 * summary stays a valid update target.
 */
export const BITBUCKET_LEGACY_SUMMARY_MARKER = '<!-- kilo-review:bitbucket:pr:';

/** Whether a Bitbucket comment body is a Code Review Summary. */
export function isBitbucketCodeReviewSummaryBody(value: string): boolean {
  const body = value.trimStart();
  return (
    body.startsWith(BITBUCKET_SUMMARY_HEADING) || body.includes(BITBUCKET_LEGACY_SUMMARY_MARKER)
  );
}

export type BitbucketSummaryCommentClassification =
  | 'candidate'
  | 'not_candidate'
  | 'incomplete_candidate';

export type BitbucketSummaryCommentInput = {
  deleted?: unknown;
  parent?: unknown;
  inline?: unknown;
  content?: unknown;
  user?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Classify one Bitbucket comment against the durable Code Review Summary
 * shape. Deleted, reply, inline and known other-author comments are definite
 * non-candidates. A summary-shaped comment (or one with no body) whose author
 * kind is absent is incomplete: it could be the summary, so callers must fail
 * closed instead of treating it as another author's comment.
 */
export function classifyBitbucketReviewSummaryComment(
  comment: BitbucketSummaryCommentInput
): BitbucketSummaryCommentClassification {
  if (comment.deleted === true) return 'not_candidate';
  if (comment.parent !== undefined && comment.parent !== null) return 'not_candidate';
  if (comment.inline !== undefined && comment.inline !== null) return 'not_candidate';

  const kind = isRecord(comment.user) ? comment.user.kind : undefined;
  if (kind !== undefined && kind !== BITBUCKET_SUMMARY_AUTHOR_KIND) return 'not_candidate';

  const body = isRecord(comment.content) ? comment.content.raw : undefined;
  const bodyMatches = typeof body === 'string' && isBitbucketCodeReviewSummaryBody(body);

  if (kind === BITBUCKET_SUMMARY_AUTHOR_KIND) {
    if (typeof body !== 'string') return 'incomplete_candidate';
    return bodyMatches ? 'candidate' : 'not_candidate';
  }

  // The author kind is absent: Bitbucket's human-user object has no kind, and
  // a missing user could be the workspace account. Only a body that cannot be
  // a summary is a safe skip.
  if (typeof body !== 'string') return 'incomplete_candidate';
  return bodyMatches ? 'incomplete_candidate' : 'not_candidate';
}
