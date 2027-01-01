/**
 * The canonical Bitbucket Cloud review scratch path and target contract.
 *
 * The code-review skill cue writes its input JSON to this path, and the
 * cloud-agent-next command guard validates the same path. Both derive it from
 * this module so the cue and the guard cannot drift. The cloud-agent-next
 * wrapper build keeps a locally resolvable mirror in
 * `services/cloud-agent-next/src/shared/bitbucket-review-target.ts`, guarded by
 * a parity test, so a change here must stay in sync with it.
 */
import { z } from 'zod';

export const BITBUCKET_REVIEW_TARGET_ENV = 'KILO_BITBUCKET_REVIEW_TARGET';

/** The environment variable names that carry a Bitbucket cloud-agent credential. */
export const BITBUCKET_TOKEN_ENV = 'BITBUCKET_TOKEN';
export const KILO_BITBUCKET_WORKSPACE_SLUG_ENV = 'KILO_BITBUCKET_WORKSPACE_SLUG';
export const KILO_BITBUCKET_REPOSITORY_SLUG_ENV = 'KILO_BITBUCKET_REPOSITORY_SLUG';
export const KILO_BITBUCKET_WORKSPACE_UUID_ENV = 'KILO_BITBUCKET_WORKSPACE_UUID';
export const KILO_BITBUCKET_REPOSITORY_UUID_ENV = 'KILO_BITBUCKET_REPOSITORY_UUID';

/** Ordered names for Bitbucket environment hints and help text. */
export const BITBUCKET_REVIEW_ENV_KEYS = [
  BITBUCKET_TOKEN_ENV,
  KILO_BITBUCKET_WORKSPACE_SLUG_ENV,
  KILO_BITBUCKET_WORKSPACE_UUID_ENV,
  KILO_BITBUCKET_REPOSITORY_SLUG_ENV,
  KILO_BITBUCKET_REPOSITORY_UUID_ENV,
] as const;

/** Per-review scratch directory the review cue writes its input JSON into. */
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

export const bitbucketReviewTargetSchema = z.strictObject({
  pullRequestId: z.number().int().positive().safe(),
  expectedHeadSha: z.string().regex(/^[0-9a-f]{40}$/),
});

export type BitbucketReviewTarget = z.infer<typeof bitbucketReviewTargetSchema>;
