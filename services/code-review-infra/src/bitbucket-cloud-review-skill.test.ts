import type * as WorkerUtils from '@kilocode/worker-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { bitbucketReviewInputPathSpy } = vi.hoisted(() => ({
  bitbucketReviewInputPathSpy: vi.fn((reviewId: string) => `/tmp/bb-${reviewId}/input.json`),
}));

vi.mock('@kilocode/worker-utils', async importOriginal => {
  const actual = await importOriginal<typeof WorkerUtils>();
  bitbucketReviewInputPathSpy.mockImplementation(actual.bitbucketReviewInputPath);
  return { ...actual, bitbucketReviewInputPath: bitbucketReviewInputPathSpy };
});

import {
  BITBUCKET_CLOUD_REVIEW_SKILL_NAME,
  buildBitbucketCloudReviewSkillCue,
} from './bitbucket-cloud-review-skill';

describe('buildBitbucketCloudReviewSkillCue', () => {
  afterEach(() => {
    bitbucketReviewInputPathSpy.mockClear();
  });

  it('derives the scratch path and write redirections from the shared contract', () => {
    const reviewId = '00000000-0000-4000-8000-000000000001';
    const expectedPath = `/tmp/bb-${reviewId}/input.json`;

    const cue = buildBitbucketCloudReviewSkillCue(reviewId, 42, 'a'.repeat(40));

    expect(bitbucketReviewInputPathSpy).toHaveBeenCalledWith(reviewId);
    expect(cue).toContain(`Load the ${BITBUCKET_CLOUD_REVIEW_SKILL_NAME} skill`);
    expect(cue).toContain(`Scratch JSON path: ${expectedPath}`);
    expect(cue).toContain(`Create command: bb comments create 42 --input - < ${expectedPath}`);
    expect(cue).toContain(
      `Batch create command: bb comments create-batch 42 --input - < ${expectedPath}`
    );
    expect(cue).toContain(
      `Update command: bb comments update 42 <COMMENT_ID> --input - < ${expectedPath}`
    );
  });
});
