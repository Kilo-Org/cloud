import { z } from 'zod';

export const BITBUCKET_REVIEW_TARGET_ENV = 'KILO_BITBUCKET_REVIEW_TARGET';

export const bitbucketReviewTargetSchema = z.strictObject({
  pullRequestId: z.number().int().positive().safe(),
  expectedHeadSha: z.string().regex(/^[0-9a-f]{40}$/),
});

export type BitbucketReviewTarget = z.infer<typeof bitbucketReviewTargetSchema>;
