import {
  BITBUCKET_REVIEW_ENV_KEYS as canonicalEnvKeys,
  BITBUCKET_REVIEW_INPUT_FILE_NAME as canonicalInputFileName,
  BITBUCKET_REVIEW_INPUT_PATH_PATTERN as canonicalInputPathPattern,
  BITBUCKET_REVIEW_SCRATCH_ROOT as canonicalScratchRoot,
  BITBUCKET_REVIEW_TARGET_ENV as canonicalTargetEnv,
  bitbucketReviewInputPath as canonicalInputPath,
  bitbucketReviewScratchDirectory as canonicalScratchDirectory,
  bitbucketReviewTargetSchema as canonicalTargetSchema,
  isBitbucketReviewInputPath as isCanonicalInputPath,
} from '@kilocode/worker-utils';
import { describe, expect, it } from 'vitest';
import {
  BITBUCKET_REVIEW_ENV_KEYS,
  BITBUCKET_REVIEW_INPUT_FILE_NAME,
  BITBUCKET_REVIEW_INPUT_PATH_PATTERN,
  BITBUCKET_REVIEW_SCRATCH_ROOT,
  BITBUCKET_REVIEW_TARGET_ENV,
  bitbucketReviewInputPath,
  bitbucketReviewScratchDirectory,
  bitbucketReviewTargetSchema,
  isBitbucketReviewInputPath,
} from './bitbucket-review-target.js';

describe('bitbucket review target mirror parity', () => {
  it('uses the same constants as the canonical contract', () => {
    expect(BITBUCKET_REVIEW_TARGET_ENV).toBe(canonicalTargetEnv);
    expect(BITBUCKET_REVIEW_ENV_KEYS).toEqual(canonicalEnvKeys);
    expect(BITBUCKET_REVIEW_SCRATCH_ROOT).toBe(canonicalScratchRoot);
    expect(BITBUCKET_REVIEW_INPUT_FILE_NAME).toBe(canonicalInputFileName);
    expect(BITBUCKET_REVIEW_INPUT_PATH_PATTERN.source).toBe(canonicalInputPathPattern.source);
    expect(BITBUCKET_REVIEW_INPUT_PATH_PATTERN.flags).toBe(canonicalInputPathPattern.flags);
  });

  it('derives the same scratch paths as the canonical contract', () => {
    const reviewIds = ['00000000-0000-4000-8000-000000000001', 'not-a-uuid', ''];
    for (const reviewId of reviewIds) {
      expect(bitbucketReviewScratchDirectory(reviewId)).toBe(canonicalScratchDirectory(reviewId));
      expect(bitbucketReviewInputPath(reviewId)).toBe(canonicalInputPath(reviewId));
    }
  });

  it('accepts and rejects the same paths as the canonical matcher', () => {
    const reviewId = '00000000-0000-4000-8000-000000000001';
    const paths = [
      `/tmp/bb-${reviewId}/input.json`,
      `/TMP/BB-${reviewId}/INPUT.JSON`,
      `/prefix/tmp/bb-${reviewId}/input.json`,
      `/tmp/bb-${reviewId}/inputXjson`,
      `/tmp/bb-${reviewId}/input.json.bak`,
      `/tmp/bb-not-a-uuid/input.json`,
    ];
    for (const path of paths) {
      expect(isBitbucketReviewInputPath(path), path).toBe(isCanonicalInputPath(path));
    }
  });

  it('accepts and rejects the same review targets as the canonical schema', () => {
    const sha = '0123456789abcdef0123456789abcdef01234567';
    const targets: unknown[] = [
      { pullRequestId: 1, expectedHeadSha: sha },
      { pullRequestId: Number.MAX_SAFE_INTEGER, expectedHeadSha: sha },
      { pullRequestId: 0, expectedHeadSha: sha },
      { pullRequestId: -1, expectedHeadSha: sha },
      { pullRequestId: 1.5, expectedHeadSha: sha },
      { pullRequestId: Number.MAX_SAFE_INTEGER + 1, expectedHeadSha: sha },
      { pullRequestId: '1', expectedHeadSha: sha },
      { pullRequestId: 1, expectedHeadSha: sha.toUpperCase() },
      { pullRequestId: 1, expectedHeadSha: sha.slice(1) },
      { pullRequestId: 1, expectedHeadSha: `${sha}0` },
      { pullRequestId: 1, expectedHeadSha: `${sha.slice(1)}g` },
      { pullRequestId: 1, expectedHeadSha: `${sha}\n` },
      { pullRequestId: 1 },
      { expectedHeadSha: sha },
      { pullRequestId: 1, expectedHeadSha: sha, extra: true },
      null,
      [],
      'target',
    ];
    for (const target of targets) {
      const local = bitbucketReviewTargetSchema.safeParse(target);
      const canonical = canonicalTargetSchema.safeParse(target);
      expect(local.success, JSON.stringify(target)).toBe(canonical.success);
      if (local.success && canonical.success) {
        expect(local.data).toEqual(canonical.data);
      }
    }
  });
});
