import * as z from 'zod';
import {
  pullRequestSummaryStateSchema,
  workspaceReviewDecisionSchema,
} from '@kilocode/app-shared/cloud-agent';
import {
  cloudAgentWorktreeIdSchema,
  hostedWorkspacePullRequestRefreshStatusSchema,
  MESSAGE_ID_FORMAT_DESCRIPTION,
  MESSAGE_ID_PATTERN,
  sessionIdSchema as kiloSessionIdSchema,
  validateCloudAgentRootSessionsCursor,
  validateCloudAgentWorkspacesCursor,
} from '@kilocode/session-ingest-contracts';
import { githubRepoPathSchema } from '@kilocode/worker-utils/cloud-agent-authority';
import {
  SandboxLifecycleStatusSchema,
  SandboxProviderLabelSchema,
  SandboxStatusDetailCodeSchema,
} from './sandbox-status';
import { SESSION_ID_RE } from './protocol';
import { canonicalOrganizationUuidSchema } from './organization-id';
import {
  billingActorSchema,
  billingSubjectSchema,
} from '../../../../packages/container-usage/src/contracts';

/**
 * Control-plane `workspace_<uuid>` session id. The accepted shape is the
 * worker/wrapper `SESSION_ID_RE`, so the accepted set changes in one place. A
 * boundary that has its own wording passes `message`; the default keeps the
 * validation message out of the user's way instead of echoing the pattern.
 */
export function controlPlaneSessionIdSchema(message = 'Invalid session ID format') {
  return z.string().regex(SESSION_ID_RE, message);
}

const messageIdSchema = z.string().regex(MESSAGE_ID_PATTERN, MESSAGE_ID_FORMAT_DESCRIPTION);

const hostedWorkspacePullRequestCountSchema = z.number().int().nonnegative();

export const workspacePullRequestChecksSchema = z
  .object({
    total: hostedWorkspacePullRequestCountSchema,
    passed: hostedWorkspacePullRequestCountSchema,
    failed: hostedWorkspacePullRequestCountSchema,
    pending: hostedWorkspacePullRequestCountSchema,
    skipped: hostedWorkspacePullRequestCountSchema,
    unknown: hostedWorkspacePullRequestCountSchema,
    complete: z.boolean(),
    available: z.boolean(),
  })
  .strict();

export const workspacePullRequestSummarySchema = z
  .object({
    url: z.string().min(1).max(2048),
    number: z.number().int().positive(),
    state: pullRequestSummaryStateSchema,
    title: z.string().max(1024).nullable(),
    headSha: z
      .string()
      .regex(/^[a-f\d]{40}$/i)
      .nullable(),
    lastSyncedAt: z.string().min(1),
    review: z
      .object({
        decision: workspaceReviewDecisionSchema.nullable(),
        available: z.boolean(),
        pending: z.boolean(),
      })
      .strict(),
    checks: workspacePullRequestChecksSchema,
    conversations: z
      .object({
        unresolved: hostedWorkspacePullRequestCountSchema.nullable(),
        complete: z.boolean(),
      })
      .strict(),
    mergeability: z
      .object({
        mergeable: z.boolean().nullable(),
        state: z.string().max(100).nullable(),
        complete: z.boolean(),
      })
      .strict(),
    partial: z.boolean(),
    unavailable: z.array(z.enum(['checks', 'statuses', 'reviews'])),
  })
  .strict();

export type WorkspacePullRequestSummary = z.infer<typeof workspacePullRequestSummarySchema>;

export const refreshHostedWorkspacePullRequestInputSchema = z
  .object({ workspaceId: cloudAgentWorktreeIdSchema })
  .strict();

export const refreshHostedWorkspacePullRequestOutputSchema = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    pullRequest: workspacePullRequestSummarySchema.nullable(),
    refresh: z
      .object({
        status: hostedWorkspacePullRequestRefreshStatusSchema,
        retryAt: z.string().nullable(),
      })
      .strict(),
  })
  .strict();

export const hostedSessionSummarySchema = z
  .object({
    kiloSessionId: kiloSessionIdSchema,
    cloudAgentSessionId: z.string().min(1),
    workspaceId: cloudAgentWorktreeIdSchema.nullable(),
    userId: z.string().min(1),
    organizationId: z.string().nullable(),
    title: z.string().max(512).nullable(),
    gitUrl: z.string().max(2048).nullable(),
    gitBranch: z.string().max(512).nullable(),
    profileId: z.string().nullable(),
    createdOnPlatform: z.string().min(1),
    created: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
  })
  .strict();

const hostedWorkspaceSessionSummarySchema = hostedSessionSummarySchema.extend({
  workspaceId: cloudAgentWorktreeIdSchema,
});

export const hostedWorkspaceSummarySchema = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    userId: z.string().min(1),
    organizationId: z.string().nullable(),
    name: z.string().nullable(),
    repositoryProvider: z.enum(['github', 'gitlab', 'bitbucket', 'git']).nullable(),
    gitUrl: z.string().max(2048).nullable(),
    gitBranch: z.string().max(512).nullable(),
    profileId: z.string().nullable(),
    pullRequest: workspacePullRequestSummarySchema.nullable(),
    deletionState: z.enum(['active', 'deleting', 'deleted']),
    created: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    lastActivity: z.number().int().nonnegative(),
    sessions: z.array(hostedWorkspaceSessionSummarySchema),
    nextSessionCursor: z
      .string()
      .min(1)
      .max(256)
      .refine(validateCloudAgentRootSessionsCursor)
      .nullable(),
  })
  .strict();

export const listHostedWorkspacesInputSchema = z
  .object({
    limit: z.number().int().min(1).max(50).default(50),
    sessionLimit: z.number().int().min(1).max(100).default(10),
    cursor: z
      .string()
      .min(1)
      .max(256)
      .refine(validateCloudAgentWorkspacesCursor, 'Invalid hosted workspaces cursor')
      .optional(),
    repositoryUrl: z.string().min(1).max(2048).optional(),
  })
  .strict();

export const listHostedWorkspacesOutputSchema = z
  .object({
    items: z.array(hostedWorkspaceSummarySchema),
    nextCursor: z.string().min(1).max(256).refine(validateCloudAgentWorkspacesCursor).nullable(),
  })
  .strict();

export const getHostedWorkspaceInputSchema = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    sessionLimit: z.number().int().min(1).max(100).default(100),
    sessionCursor: z
      .string()
      .min(1)
      .max(256)
      .refine(validateCloudAgentRootSessionsCursor, 'Invalid hosted sessions cursor')
      .optional(),
  })
  .strict();

export const getHostedWorkspaceOutputSchema = hostedWorkspaceSummarySchema.nullable();

export const listHostedSessionsInputSchema = z
  .object({
    limit: z.number().int().min(1).max(100).default(100),
    cursor: z
      .string()
      .min(1)
      .max(256)
      .refine(validateCloudAgentRootSessionsCursor, 'Invalid hosted sessions cursor')
      .optional(),
  })
  .strict();

export const listHostedSessionsOutputSchema = z
  .object({
    items: z.array(hostedSessionSummarySchema),
    nextCursor: z.string().min(1).max(256).refine(validateCloudAgentRootSessionsCursor).nullable(),
  })
  .strict();

export const listHostedWorkspaceRepositoriesInputSchema = z
  .object({
    organizationId: canonicalOrganizationUuidSchema,
    integrationId: z.uuid(),
    primaryRepo: githubRepoPathSchema,
    page: z.int().min(1).max(100).optional(),
  })
  .strict();

export const listHostedWorkspaceRepositoriesOutputSchema = z
  .object({
    hostedAdditionalRepositoriesVersion: z.literal(1),
    repositories: z
      .array(
        z
          .object({
            id: z.int().positive(),
            fullName: githubRepoPathSchema,
            private: z.boolean(),
          })
          .strict()
      )
      .max(100),
    nextPage: z.int().min(1).max(100).optional(),
  })
  .strict();

export const getHostedWorkspaceStatusInputSchema = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    kilocodeOrganizationId: canonicalOrganizationUuidSchema.optional(),
  })
  .strict();

export const hostedWorkspaceComputeSchema = z
  .object({
    status: SandboxLifecycleStatusSchema,
    detailCode: SandboxStatusDetailCodeSchema,
    provider: SandboxProviderLabelSchema,
    observedAt: z.number().int().nonnegative(),
    estimatedSleepAt: z.number().int().nonnegative().nullable(),
  })
  .strict();

export const getHostedWorkspaceStatusOutputSchema = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    userId: z.string().min(1),
    organizationId: z.string().nullable(),
    deletionState: z.enum(['active', 'deleting', 'deleted']),
    observedAt: z.number().int().nonnegative(),
    compute: hostedWorkspaceComputeSchema,
    activity: z
      .object({
        activeSessionCount: z.number().int().nonnegative(),
        hasActiveTurn: z.boolean(),
      })
      .strict(),
    wakeOnInput: z
      .object({
        available: z.boolean(),
        blockedReason: z
          .enum(['deleting', 'deleted', 'billing_blocked', 'billing_status_unavailable'])
          .nullable(),
      })
      .strict(),
    billing: z
      .object({
        payer: billingSubjectSchema.nullable(),
        actor: billingActorSchema.nullable(),
        onBehalfOf: billingSubjectSchema.nullable(),
        sku: z.string().min(1).max(128).nullable(),
        blocked: z.boolean().nullable(),
        enforcementRequested: z.boolean(),
        intervalStartedAt: z.number().int().nonnegative().nullable(),
        rate: z
          .object({
            rateCentsPerSecond: z.string().min(1).max(32),
            estimatedHourlyMicrodollars: z.number().int().nonnegative(),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    deletion: z
      .object({
        started: z.boolean(),
        completed: z.boolean(),
        startedAt: z.number().int().nonnegative().nullable(),
        phase: z.enum(['not_started', 'runtime_cleanup', 'finalizing', 'completed']),
        sessionCount: z.number().int().nonnegative(),
        runtimeLocationCount: z.number().int().nonnegative(),
        completedRuntimeLocationCount: z.number().int().nonnegative(),
        remainingRuntimeLocationCount: z.number().int().nonnegative(),
        deletedSessionIds: z.array(z.string().min(1)),
      })
      .strict(),
  })
  .strict();

export const getHostedTurnResultInputSchema = z
  .object({
    sessionId: z
      .union([kiloSessionIdSchema, controlPlaneSessionIdSchema()])
      .describe('A ses_ web session ID or a workspace_ Cloud Agent session ID'),
    messageId: messageIdSchema.optional().describe('Exact submitted message to read'),
  })
  .strict();

export function createHostedTurnResultOutputSchema<T extends z.ZodType>(turnSchema: T) {
  return z
    .object({
      cloudAgentSessionId: controlPlaneSessionIdSchema(),
      turn: turnSchema.nullable(),
    })
    .strict();
}
