import { describe, expect, it } from 'vitest';
import {
  BITBUCKET_REVIEW_INPUT_FILE_NAME,
  BITBUCKET_REVIEW_INPUT_PATH_PATTERN,
  bitbucketReviewInputPath,
  isBitbucketReviewInputPath,
} from './bitbucket-review-target.js';

describe('isBitbucketReviewInputPath', () => {
  const reviewId = '00000000-0000-4000-8000-000000000001';
  const inputPath = bitbucketReviewInputPath(reviewId);

  it('accepts the exact scratch input path produced by bitbucketReviewInputPath', () => {
    expect(inputPath).toBe(`/tmp/bb-${reviewId}/${BITBUCKET_REVIEW_INPUT_FILE_NAME}`);
    expect(isBitbucketReviewInputPath(inputPath)).toBe(true);
    expect(BITBUCKET_REVIEW_INPUT_PATH_PATTERN.test(inputPath)).toBe(true);
  });

  it('accepts the exact path case-insensitively', () => {
    expect(isBitbucketReviewInputPath(inputPath.toUpperCase())).toBe(true);
    expect(isBitbucketReviewInputPath(inputPath.toLowerCase())).toBe(true);
  });

  it('rejects prefixed paths', () => {
    for (const prefixed of [
      `/prefix${inputPath}`,
      `x${inputPath}`,
      `/tmp/extra${inputPath}`,
      ` ${inputPath}`,
      `\n${inputPath}`,
      `\t${inputPath}`,
    ]) {
      expect(isBitbucketReviewInputPath(prefixed), prefixed).toBe(false);
    }
  });

  it('rejects suffixed paths', () => {
    for (const suffixed of [
      `${inputPath}.bak`,
      `${inputPath}x`,
      `${inputPath}/extra`,
      `${inputPath} `,
      `${inputPath}\n`,
      `${inputPath}\t`,
    ]) {
      expect(isBitbucketReviewInputPath(suffixed), suffixed).toBe(false);
    }
  });

  it('rejects unescaped dot substitutions in the file name', () => {
    expect(isBitbucketReviewInputPath(`/tmp/bb-${reviewId}/inputXjson`)).toBe(false);
    expect(isBitbucketReviewInputPath(`/tmp/bb-${reviewId}/input-json`)).toBe(false);
  });

  it('rejects non-UUID review IDs and invalid UUID version or variant nibbles', () => {
    for (const badReviewId of [
      'not-a-uuid',
      '00000000-0000-0000-8000-000000000001',
      '00000000-0000-4000-0000-000000000001',
      '00000000-0000-9000-8000-000000000001',
      '00000000-0000-4000-c000-000000000001',
    ]) {
      expect(isBitbucketReviewInputPath(`/tmp/bb-${badReviewId}/input.json`), badReviewId).toBe(
        false
      );
    }
  });
});
