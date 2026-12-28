/**
 * The canonical rule for recognising a Bitbucket Code Review Summary body.
 *
 * The provider CLI uses it to find the durable summary (its duplicate-create
 * fence and its update scope), the review wrapper uses it to decide whether a
 * completed write published the summary, and the web verifier classifies
 * comments with it. The cloud-agent-next wrapper build keeps a locally
 * resolvable mirror in `services/cloud-agent-next/src/shared/bitbucket-review-summary.ts`,
 * guarded by a parity test, so a change here must stay in sync with it.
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
