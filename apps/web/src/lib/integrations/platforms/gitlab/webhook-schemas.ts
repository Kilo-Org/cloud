/**
 * GitLab Webhook Payload Schemas
 *
 * Zod schemas for validating GitLab webhook payloads.
 * Reference: https://docs.gitlab.com/ee/user/project/integrations/webhook_events.html
 */

import { z } from 'zod';

const GitLabUserSchema = z.object({
  id: z.number(),
  name: z.string(),
  username: z.string(),
  email: z.string().optional(),
  avatar_url: z.string().optional(),
});

const GitLabProjectSchema = z.object({
  id: z.number(),
  name: z.string(),
  description: z.string().nullable().optional(),
  web_url: z.string(),
  avatar_url: z.string().nullable().optional(),
  git_ssh_url: z.string().optional(),
  git_http_url: z.string().optional(),
  namespace: z.string(),
  visibility_level: z.number().optional(),
  path_with_namespace: z.string(),
  default_branch: z.string(),
  homepage: z.string().optional(),
  url: z.string().optional(),
  ssh_url: z.string().optional(),
  http_url: z.string().optional(),
});

const GitLabRepositorySchema = z.object({
  name: z.string(),
  url: z.string(),
  description: z.string().nullable().optional(),
  homepage: z.string().optional(),
});

const GitLabCommitSchema = z.object({
  id: z.string(),
  message: z.string(),
  title: z.string().optional(),
  timestamp: z.string().optional(),
  url: z.string().optional(),
  author: z
    .object({
      name: z.string(),
      email: z.string(),
    })
    .optional(),
});

const GitLabLabelSchema = z.object({
  id: z.number(),
  title: z.string(),
  color: z.string(),
  project_id: z.number().nullable().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  template: z.boolean().optional(),
  description: z.string().nullable().optional(),
  type: z.string().optional(),
  group_id: z.number().nullable().optional(),
});

const MergeRequestObjectAttributesSchema = z.object({
  id: z.number(),
  iid: z.number(), // Internal ID - equivalent to PR number
  title: z.string(),
  description: z.string().nullable().optional(),
  state: z.enum(['opened', 'closed', 'merged', 'locked']),
  action: z
    .enum([
      'open',
      'close',
      'reopen',
      'update',
      'merge',
      'approved',
      'unapproved',
      'approval',
      'unapproval',
    ])
    .optional(),
  source_branch: z.string(),
  target_branch: z.string(),
  source_project_id: z.number(),
  target_project_id: z.number(),
  author_id: z.number(),
  assignee_id: z.number().nullable().optional(),
  assignee_ids: z.array(z.number()).optional(),
  reviewer_ids: z.array(z.number()).optional(),
  created_at: z.string(),
  updated_at: z.string(),
  merged_at: z.string().nullable().optional(),
  closed_at: z.string().nullable().optional(),
  last_edited_at: z.string().nullable().optional(),
  last_edited_by_id: z.number().nullable().optional(),
  milestone_id: z.number().nullable().optional(),
  merge_status: z.string().optional(),
  detailed_merge_status: z.string().optional(),
  merge_error: z.string().nullable().optional(),
  merge_user_id: z.number().nullable().optional(),
  merge_commit_sha: z.string().nullable().optional(),
  squash_commit_sha: z.string().nullable().optional(),
  head_pipeline_id: z.number().nullable().optional(),
  work_in_progress: z.boolean().optional(),
  draft: z.boolean().optional(),
  url: z.string(),
  source: z.object({ path_with_namespace: z.string() }).optional(),
  target: z.object({ path_with_namespace: z.string() }).optional(),
  last_commit: GitLabCommitSchema.optional(),
  labels: z.array(GitLabLabelSchema).optional(),
  blocking_discussions_resolved: z.boolean().optional(),
  first_contribution: z.boolean().optional(),
});

export const MergeRequestPayloadSchema = z.object({
  object_kind: z.literal('merge_request'),
  event_type: z.literal('merge_request'),
  user: GitLabUserSchema,
  project: GitLabProjectSchema,
  repository: GitLabRepositorySchema.optional(),
  object_attributes: MergeRequestObjectAttributesSchema,
  labels: z.array(GitLabLabelSchema).optional(),
  changes: z
    .object({
      title: z
        .object({
          previous: z.string().optional(),
          current: z.string().optional(),
        })
        .optional(),
      description: z
        .object({
          previous: z.string().nullable().optional(),
          current: z.string().nullable().optional(),
        })
        .optional(),
      draft: z
        .object({
          previous: z.boolean().optional(),
          current: z.boolean().optional(),
        })
        .optional(),
      labels: z
        .object({
          previous: z.array(GitLabLabelSchema).optional(),
          current: z.array(GitLabLabelSchema).optional(),
        })
        .optional(),
    })
    .optional(),
  assignees: z.array(GitLabUserSchema).optional(),
  reviewers: z.array(GitLabUserSchema).optional(),
});

export type MergeRequestPayload = z.infer<typeof MergeRequestPayloadSchema>;
