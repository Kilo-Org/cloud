import {
  BITBUCKET_REVIEW_INPUT_FILE_NAME as canonicalInputFileName,
  BITBUCKET_REVIEW_INPUT_PATH_PATTERN as canonicalInputPathPattern,
  BITBUCKET_REVIEW_SCRATCH_ROOT as canonicalScratchRoot,
  bitbucketReviewInputPath as canonicalInputPath,
  bitbucketReviewScratchDirectory as canonicalScratchDirectory,
  isBitbucketReviewInputPath as canonicalIsInputPath,
} from '@kilocode/app-shared/code-review';
import { describe, expect, it } from 'vitest';
import {
  BITBUCKET_REVIEW_INPUT_FILE_NAME,
  BITBUCKET_REVIEW_INPUT_PATH_PATTERN,
  BITBUCKET_REVIEW_SCRATCH_ROOT,
  bitbucketReviewInputPath,
  bitbucketReviewScratchDirectory,
  isBitbucketReviewInputPath,
} from './bitbucket-review-target.js';

describe('bitbucket review scratch path mirror parity', () => {
  it('uses the same constants as the canonical contract', () => {
    expect(BITBUCKET_REVIEW_SCRATCH_ROOT).toBe(canonicalScratchRoot);
    expect(BITBUCKET_REVIEW_INPUT_FILE_NAME).toBe(canonicalInputFileName);
    expect(BITBUCKET_REVIEW_INPUT_PATH_PATTERN.source).toBe(canonicalInputPathPattern.source);
    expect(BITBUCKET_REVIEW_INPUT_PATH_PATTERN.flags).toBe(canonicalInputPathPattern.flags);
  });

  it('derives the same paths and accepts the same input paths as the canonical contract', () => {
    const reviewId = '00000000-0000-4000-8000-000000000001';
    expect(bitbucketReviewScratchDirectory(reviewId)).toBe(canonicalScratchDirectory(reviewId));
    expect(bitbucketReviewInputPath(reviewId)).toBe(canonicalInputPath(reviewId));

    const paths = [
      canonicalInputPath(reviewId),
      canonicalInputPath(reviewId).toUpperCase(),
      `/prefix${canonicalInputPath(reviewId)}`,
      '/tmp/bb-other/input.json',
      `/tmp/bb-${reviewId}/inputXjson`,
    ];
    for (const path of paths) {
      expect(isBitbucketReviewInputPath(path), path).toBe(canonicalIsInputPath(path));
    }
  });
});
