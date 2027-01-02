/**
 * Canonical Bitbucket code-review scratch path contract.
 *
 * The code-review skill cue writes its input JSON under this per-review scratch
 * root, and the cloud-agent command guard allows only the exact matching input
 * path. Keeping both on one contract prevents the cue and the guard from
 * drifting.
 */
export const BITBUCKET_REVIEW_SCRATCH_ROOT = '/tmp/bb-';
export const BITBUCKET_REVIEW_INPUT_FILE_NAME = 'input.json';

export function bitbucketReviewScratchDirectory(reviewId: string): string {
  return `${BITBUCKET_REVIEW_SCRATCH_ROOT}${reviewId}`;
}

export function bitbucketReviewInputPath(reviewId: string): string {
  return `${bitbucketReviewScratchDirectory(reviewId)}/${BITBUCKET_REVIEW_INPUT_FILE_NAME}`;
}

const BITBUCKET_REVIEW_ID_UUID_PATTERN =
  '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The exact UUID-shaped scratch input path the review cue hands the agent. */
export const BITBUCKET_REVIEW_INPUT_PATH_PATTERN = new RegExp(
  `^${escapeRegExp(BITBUCKET_REVIEW_SCRATCH_ROOT)}${BITBUCKET_REVIEW_ID_UUID_PATTERN}/${escapeRegExp(BITBUCKET_REVIEW_INPUT_FILE_NAME)}$`,
  'i'
);

export function isBitbucketReviewInputPath(value: string): boolean {
  return BITBUCKET_REVIEW_INPUT_PATH_PATTERN.test(value);
}
