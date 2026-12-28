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
