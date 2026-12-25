import * as z from 'zod';

const GitHubAccountSchema = z.object({
  id: z.number(),
  login: z.string(),
  type: z.string().optional(),
});

const GitHubRequesterSchema = z.object({
  id: z.number(),
  login: z.string(),
});

const GitHubInstallationSchema = z.object({
  id: z.number(),
  account: GitHubAccountSchema,
  repository_selection: z.string(),
  permissions: z.record(z.string(), z.unknown()),
  events: z.array(z.string()).optional(),
  created_at: z.string(),
});

export const GitHubSenderSchema = z.object({
  login: z.string(),
});

export const GitHubAppAuthorizationRevokedPayloadSchema = z.object({
  action: z.literal('revoked'),
  sender: z.object({
    id: z.number(),
    login: z.string(),
  }),
});

// installation.created always carries `sender.id`; the handler compares the
// delivery's GitHub identities with the pending request's recorded requester,
// so the id must survive validation instead of being stripped.
const InstallationCreatedSenderSchema = GitHubSenderSchema.extend({
  id: z.number(),
});

export const InstallationCreatedPayloadSchema = z.object({
  action: z.literal('created'),
  installation: GitHubInstallationSchema,
  requester: GitHubRequesterSchema.nullable().optional(),
  sender: InstallationCreatedSenderSchema.optional(),
});

export const InstallationDeletedPayloadSchema = z.object({
  action: z.literal('deleted'),
  installation: z.object({
    id: z.number(),
  }),
  sender: GitHubSenderSchema.optional(),
});

export const InstallationDeletedWebhookPayloadSchema = InstallationDeletedPayloadSchema.extend({
  installation: InstallationDeletedPayloadSchema.shape.installation.nullable(),
});

export const InstallationSuspendPayloadSchema = z.object({
  action: z.literal('suspend'),
  installation: z.object({
    id: z.number(),
  }),
  sender: GitHubSenderSchema.optional(),
});

export const InstallationUnsuspendPayloadSchema = z.object({
  action: z.literal('unsuspend'),
  installation: z.object({
    id: z.number(),
  }),
  sender: GitHubSenderSchema.optional(),
});

export const InstallationTargetRenamedPayloadSchema = z.object({
  action: z.literal('renamed'),
  installation: z.object({
    id: z.number(),
  }),
  account: z.object({}).passthrough(),
  changes: z.object({}).passthrough(),
  target_type: z.string(),
});

export const RepositoryRenamedPayloadSchema = z.object({
  action: z.literal('renamed'),
  installation: z.object({
    id: z.number(),
  }),
  repository: z.object({
    id: z.number(),
    name: z.string().min(1),
    full_name: z.string().min(1),
    private: z.boolean().optional(),
  }),
});

export const InstallationRepositoriesPayloadSchema = z.object({
  action: z.enum(['added', 'removed']),
  installation: z.object({
    id: z.number(),
  }),
  repositories_added: z
    .array(
      z.object({
        id: z.number(),
        name: z.string(),
        full_name: z.string(),
        private: z.boolean(),
      })
    )
    .optional(),
  repositories_removed: z
    .array(
      z.object({
        id: z.number(),
        name: z.string(),
        full_name: z.string(),
        private: z.boolean(),
      })
    )
    .optional(),
});

export const PushEventPayloadSchema = z.object({
  ref: z.string(),
  repository: z.object({
    full_name: z.string(),
  }),
  deleted: z.boolean(),
});

export const GitHubRepositorySchema = z.object({
  id: z.number(),
  name: z.string(),
  full_name: z.string(),
  private: z.boolean().optional(),
  owner: z.object({
    login: z.string(),
  }),
});

/**
 * GitHub's stack metadata on a pull request. Every numeric member is nullable
 * and optional: the field is present only while the pull request belongs to a
 * stack, and external payloads have been observed with a `stack` object whose
 * members are null. A malformed/absent stack must not reject the whole webhook,
 * because the PR state, review decision and session verification in the same
 * delivery are still useful.
 */
export const GitHubStackSchema = z
  .object({
    number: z.number().nullable().optional(),
    position: z.number().nullable().optional(),
    size: z.number().nullable().optional(),
    // Bottom-to-top membership list. When present it is authoritative for
    // stack size and this PR's 1-based position. Kept permissive so a
    // malformed stack member never rejects the rest of the webhook.
    pull_requests: z.unknown().optional(),
  })
  .passthrough();

export const PullRequestPayloadSchema = z.object({
  action: z.string(),
  pull_request: z.object({
    number: z.number(),
    title: z.string(),
    body: z.string().nullable().optional(),
    state: z.string(),
    draft: z.boolean().optional(),
    merged: z.boolean().nullable().optional(),
    mergeable: z.boolean().nullable().optional(),
    mergeable_state: z.string().nullable().optional(),
    html_url: z.string().optional(),
    created_at: z.string().datetime().optional(),
    updated_at: z.string().datetime().optional(),
    closed_at: z.string().datetime().nullable().optional(),
    user: z.object({
      id: z.number(),
      login: z.string(),
      avatar_url: z.string(),
      // GitHub account type: 'User' | 'Bot' | 'Organization'. Used to hard-exclude bot-authored
      // PRs (dependabot/renovate/etc.) from the council review path. GitHub always sends this on
      // real PR webhooks; a missing value only occurs in partial payloads/fixtures. Defaults to
      // 'User' (a regular, non-bot account) so an absent type fails open: the PR stays eligible for
      // council rather than being treated as a bot. Explicit default over `.optional()` documents
      // the assumption and removes the `undefined` case for consumers.
      type: z.string().default('User'),
    }),
    // PR labels, used by the optional council `required_labels` selection gate. Only `name` is
    // read; other label fields are ignored. Optional for payloads/fixtures that omit labels.
    labels: z.array(z.object({ name: z.string() })).optional(),
    head: z.object({
      sha: z.string(),
      ref: z.string(),
      repo: z
        .object({
          full_name: z.string(),
          clone_url: z.string().optional(),
          html_url: z.string().optional(),
        })
        .nullable()
        .optional(),
    }),
    base: z.object({
      sha: z.string(),
      ref: z.string(),
    }),
    // Stack membership accompanies lifecycle events while the PR is stacked.
    stack: GitHubStackSchema.nullable().optional(),
  }),
  repository: GitHubRepositorySchema,
  installation: z.object({
    id: z.number(),
  }),
  sender: GitHubSenderSchema.optional(),
  // The `stacked` action carries the stack at the payload's top level.
  stack: GitHubStackSchema.nullable().optional(),
});

// GitHub author_association values from webhook payloads
export const GitHubAuthorAssociationSchema = z.enum([
  'COLLABORATOR',
  'CONTRIBUTOR',
  'FIRST_TIMER',
  'FIRST_TIME_CONTRIBUTOR',
  'MANNEQUIN',
  'MEMBER',
  'NONE',
  'OWNER',
]);

export const PullRequestReviewCommentPayloadSchema = z.object({
  action: z.string(),
  comment: z.object({
    id: z.number().int(),
    body: z.string(),
    user: z.object({
      login: z.string(),
      type: z.string().optional(),
    }),
    in_reply_to_id: z.number().int().nullable().optional(),
    created_at: z.string().optional(),
    html_url: z.string(),
    path: z.string(),
    line: z.number().nullable().optional(),
    diff_hunk: z.string(),
    author_association: GitHubAuthorAssociationSchema,
  }),
  pull_request: z.object({
    number: z.number(),
    title: z.string(),
    html_url: z.string().optional(),
    user: z.object({
      login: z.string(),
    }),
    head: z.object({
      sha: z.string(),
      ref: z.string(),
    }),
    base: z.object({
      ref: z.string(),
    }),
  }),
  repository: GitHubRepositorySchema,
  installation: z.object({
    id: z.number(),
  }),
  sender: GitHubSenderSchema.optional(),
});

export const PullRequestReviewPayloadSchema = z.object({
  action: z.enum(['submitted', 'edited', 'dismissed']),
  review: z.object({
    id: z.number(),
    state: z.enum(['approved', 'changes_requested', 'commented', 'dismissed']),
    user: z.object({ login: z.string() }).nullish(),
  }),
  pull_request: z.object({
    number: z.number(),
    state: z.enum(['open', 'closed']),
    merged: z.boolean().optional(),
    html_url: z.string(),
    title: z.string(),
    head: z.object({
      sha: z.string(),
      ref: z.string(),
      repo: z
        .object({
          full_name: z.string(),
          clone_url: z.string(),
          html_url: z.string(),
        })
        .nullable(),
    }),
  }),
  repository: z.object({
    id: z.number(),
    name: z.string(),
    full_name: z.string(),
    owner: z.object({ login: z.string() }),
  }),
  installation: z.object({ id: z.number() }),
});

export type GitHubAppAuthorizationRevokedPayload = z.infer<
  typeof GitHubAppAuthorizationRevokedPayloadSchema
>;
export type InstallationCreatedPayload = z.infer<typeof InstallationCreatedPayloadSchema>;
export type InstallationDeletedPayload = z.infer<typeof InstallationDeletedPayloadSchema>;
export type InstallationSuspendPayload = z.infer<typeof InstallationSuspendPayloadSchema>;
export type InstallationUnsuspendPayload = z.infer<typeof InstallationUnsuspendPayloadSchema>;
export type InstallationTargetRenamedPayload = z.infer<
  typeof InstallationTargetRenamedPayloadSchema
>;
export type RepositoryRenamedPayload = z.infer<typeof RepositoryRenamedPayloadSchema>;
export type InstallationRepositoriesPayload = z.infer<typeof InstallationRepositoriesPayloadSchema>;
export type PushEventPayload = z.infer<typeof PushEventPayloadSchema>;
export type PullRequestPayload = z.infer<typeof PullRequestPayloadSchema>;
export type PullRequestReviewCommentPayload = z.infer<typeof PullRequestReviewCommentPayloadSchema>;
export type PullRequestReviewPayload = z.infer<typeof PullRequestReviewPayloadSchema>;
export type GitHubAuthorAssociation = z.infer<typeof GitHubAuthorAssociationSchema>;
