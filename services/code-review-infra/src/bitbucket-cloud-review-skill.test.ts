import { bitbucketReviewInputPath } from '@kilocode/app-shared/code-review';
import { describe, expect, it } from 'vitest';
import { buildBitbucketCloudReviewSkillCue } from './bitbucket-cloud-review-skill';

describe('buildBitbucketCloudReviewSkillCue', () => {
  const reviewId = '00000000-0000-4000-8000-000000000001';
  const pullRequestId = 42;
  const expectedHeadSha = 'a'.repeat(40);

  it('uses the canonical Bitbucket review scratch path for every write command', () => {
    const cue = buildBitbucketCloudReviewSkillCue(reviewId, pullRequestId, expectedHeadSha);
    const scratchPath = `/tmp/bb-${reviewId}/input.json`;

    expect(scratchPath).toBe(bitbucketReviewInputPath(reviewId));
    expect(cue).toContain(`Scratch JSON path: ${scratchPath}`);
    expect(cue).toContain(
      `Create command: bb comments create ${pullRequestId} --input - < ${scratchPath}`
    );
    expect(cue).toContain(
      `Batch create command: bb comments create-batch ${pullRequestId} --input - < ${scratchPath}`
    );
    expect(cue).toContain(
      `Update command: bb comments update ${pullRequestId} <COMMENT_ID> --input - < ${scratchPath}`
    );
  });
});
