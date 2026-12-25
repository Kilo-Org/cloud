import { z } from 'zod';

const listLimit = 100;
const titleSchema = z.string().min(1).max(1024);
const optionalBodySchema = z.string().max(65_536).optional();
const requiredBodySchema = z.string().min(1).max(65_536);
const refNameSchema = z.string().min(1);
const commitOidSchema = z.string().regex(/^[a-f0-9]{40}$/);
const reviewEventSchema = z.enum(['COMMENT', 'REQUEST_CHANGES', 'APPROVE']);
const reviewSideSchema = z.enum(['LEFT', 'RIGHT']);
const reviewPathSchema = z.string().min(1).max(4096);
const positiveIntSchema = z.number().int().positive();
const clientMutationIdSchema = z.string().max(256).optional();
const nodeIdSchema = z.string().min(1);

const restReviewLocation = {
  path: reviewPathSchema.optional(),
  line: positiveIntSchema.optional(),
  side: reviewSideSchema.optional(),
  start_line: positiveIntSchema.optional(),
  start_side: reviewSideSchema.optional(),
  position: positiveIntSchema.optional(),
};

export const pullRequestCreateSchema = z
  .object({
    title: titleSchema,
    body: optionalBodySchema,
    head: refNameSchema,
    base: refNameSchema,
    draft: z.boolean().optional(),
    maintainer_can_modify: z.boolean().optional(),
  })
  .strict();
export const pullRequestUpdateSchema = z
  .object({
    title: titleSchema.optional(),
    body: optionalBodySchema,
    state: z.enum(['open', 'closed']).optional(),
    base: refNameSchema.optional(),
    maintainer_can_modify: z.boolean().optional(),
  })
  .strict()
  .refine(value => Object.keys(value).length > 0);
export const commentSchema = z.object({ body: requiredBodySchema }).strict();
export const pullReviewSchema = z
  .object({
    body: optionalBodySchema,
    event: reviewEventSchema,
    commit_id: commitOidSchema.optional(),
    comments: z
      .array(z.object({ body: requiredBodySchema, ...restReviewLocation }).strict())
      .max(listLimit)
      .optional(),
  })
  .strict();
export const reviewCommentSchema = z
  .object({
    body: requiredBodySchema,
    commit_id: commitOidSchema.optional(),
    subject_type: z.enum(['line', 'file']).optional(),
    in_reply_to: positiveIntSchema.optional(),
    ...restReviewLocation,
  })
  .strict();

export const issueFields = {
  title: titleSchema,
  body: optionalBodySchema,
  assignees: z.array(z.string().min(1)).max(listLimit).optional(),
  labels: z
    .array(z.union([z.string(), z.number().int().positive()]))
    .max(listLimit)
    .optional(),
  milestone: positiveIntSchema.nullable().optional(),
};
export const issueCreateSchema = z.object(issueFields).strict();
export const issueUpdateSchema = z
  .object({
    ...issueFields,
    title: titleSchema.optional(),
    state: z.enum(['open', 'closed']).optional(),
    state_reason: z.enum(['completed', 'not_planned', 'reopened']).nullable().optional(),
  })
  .strict();

export const graphqlCreatePullRequestSchema = z
  .object({
    repositoryId: nodeIdSchema,
    headRefName: refNameSchema,
    baseRefName: refNameSchema,
    title: titleSchema,
    body: optionalBodySchema,
    draft: z.boolean().optional(),
    maintainerCanModify: z.boolean().optional(),
    clientMutationId: clientMutationIdSchema,
  })
  .strict();
export const graphqlUpdatePullRequestSchema = z
  .object({
    pullRequestId: nodeIdSchema,
    title: titleSchema.optional(),
    body: optionalBodySchema,
    baseRefName: refNameSchema.optional(),
    state: z.enum(['OPEN', 'CLOSED']).optional(),
    maintainerCanModify: z.boolean().optional(),
    clientMutationId: clientMutationIdSchema,
  })
  .strict();
export const graphqlPullActionSchema = z
  .object({ pullRequestId: nodeIdSchema, clientMutationId: clientMutationIdSchema })
  .strict();
export const graphqlCommentSchema = z
  .object({
    subjectId: nodeIdSchema,
    body: requiredBodySchema,
    clientMutationId: clientMutationIdSchema,
  })
  .strict();
export const graphqlReviewSchema = z
  .object({
    pullRequestId: nodeIdSchema,
    event: reviewEventSchema,
    body: optionalBodySchema,
    commitOID: commitOidSchema.optional(),
    threads: z
      .array(
        z
          .object({
            path: reviewPathSchema,
            body: requiredBodySchema,
            line: positiveIntSchema.optional(),
            side: reviewSideSchema.optional(),
            startLine: positiveIntSchema.optional(),
            startSide: reviewSideSchema.optional(),
            subjectType: z.enum(['LINE', 'FILE']).optional(),
          })
          .strict()
      )
      .max(listLimit)
      .optional(),
    clientMutationId: clientMutationIdSchema,
  })
  .strict();

export const graphqlIssueFields = {
  title: titleSchema,
  body: optionalBodySchema,
  assigneeIds: z.array(z.string().min(1)).max(listLimit).optional(),
  labelIds: z.array(z.string().min(1)).max(listLimit).optional(),
  milestoneId: z.string().min(1).nullable().optional(),
  clientMutationId: clientMutationIdSchema,
};
export const graphqlCreateIssueSchema = z
  .object({ repositoryId: nodeIdSchema, ...graphqlIssueFields })
  .strict();
export const graphqlUpdateIssueSchema = z
  .object({
    id: nodeIdSchema,
    ...graphqlIssueFields,
    title: titleSchema.optional(),
    state: z.enum(['OPEN', 'CLOSED']).optional(),
  })
  .strict();
export const graphqlIssueActionSchema = z
  .object({
    issueId: nodeIdSchema,
    stateReason: z.enum(['COMPLETED', 'NOT_PLANNED']).optional(),
    clientMutationId: clientMutationIdSchema,
  })
  .strict();
