import {
  BITBUCKET_REVIEW_ENV_KEYS as canonicalEnvKeys,
  BITBUCKET_REVIEW_INPUT_FILE_NAME as canonicalInputFileName,
  BITBUCKET_REVIEW_INPUT_PATH_PATTERN as canonicalInputPathPattern,
  BITBUCKET_REVIEW_SCRATCH_ROOT as canonicalScratchRoot,
  BITBUCKET_REVIEW_TARGET_ENV as canonicalTargetEnv,
  bitbucketReviewInputPath as canonicalInputPath,
  bitbucketReviewScratchDirectory as canonicalScratchDirectory,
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
});
