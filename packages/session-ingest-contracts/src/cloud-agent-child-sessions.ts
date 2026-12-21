import { z } from 'zod';
import { cloudAgentWorktreeIdSchema } from './cloud-agent-ids';
import { MESSAGE_ID_PATTERN } from './message-id';
import { sessionIdSchema as kiloSessionIdSchema } from './rpc-contract';
import { associatedPrBackwardCompatSchema } from './session-associated-pr';
import {
  CLOUD_AGENT_SAFE_FAILURE_MESSAGE_MAX_LENGTH,
  CloudAgentSafeFailureSchema,
  SessionMessageCompletionSourceSchema,
} from './cloud-agent-session-failure';

export const cloudAgentMessageIdSchema = z.string().regex(MESSAGE_ID_PATTERN);

// Matches the Worker/web control-plane session id rule (`workspace_<uuid>`)
// without tightening the UUID variant bits older ids may carry.
const cloudAgentWorkspaceSessionIdSchema = z
  .string()
  .regex(
    /^workspace_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
    'Invalid session ID format'
  );

/**
 * Shared child-session response schemas for Cloud Agent's authority surface.
 *
 * The Worker remains the strict output authority; web and the MCP task bridge
 * consume the same canonical field rules without re-declaring enums or fields.
 */

export const cloudAgentListChildSessionsSessionSchema = z.object({
  cloudAgentSessionId: cloudAgentWorkspaceSessionIdSchema,
  initialMessageId: cloudAgentMessageIdSchema.optional(),
  worktreeId: cloudAgentWorktreeIdSchema.optional(),
});

export const cloudAgentListChildSessionsOutputSchema = z.object({
  sessions: z.array(cloudAgentListChildSessionsSessionSchema),
  nextCursor: z.uuid().optional(),
});
export type CloudAgentListChildSessionsOutput = z.infer<
  typeof cloudAgentListChildSessionsOutputSchema
>;

export const cloudAgentExecutionStatusSchema = z
  .object({
    id: z.string(),
    status: z.enum(['pending', 'running', 'completed', 'failed', 'interrupted']),
    startedAt: z.number(),
    lastHeartbeat: z.number().nullable(),
    processId: z.string().nullable(),
    error: z.string().nullable(),
    health: z.enum(['healthy', 'stale', 'unknown']),
  })
  .nullable();

export const cloudAgentGetSessionOutputSchema = z.object({
  // Session identifiers
  sessionId: z.string(),
  kiloSessionId: kiloSessionIdSchema.optional(),
  userId: z.string(),
  orgId: z.string().optional(),
  sandboxId: z.string().optional(),
  environmentId: z.string().uuid().optional(),
  title: z.string().nullable().optional(),
  associatedPr: associatedPrBackwardCompatSchema.nullable().optional(),
  totalCostMicrodollars: z.number().finite().nonnegative().nullable().optional(),
  createdOnPlatform: z.string().nullable().optional(),
  profileId: z.string().nullable().optional(),

  // Worktree ownership (present only for worktree sessions)
  worktreeId: z.string().nullable().optional(),
  parentSessionId: z.string().nullable().optional(),
  cloudAgentSessionScopeId: z.string().nullable().optional(),
  parentCloudAgentSessionId: z.string().optional(),

  // Repository info (no tokens)
  githubRepo: z.string().optional(),
  gitUrl: z.string().optional(),
  platform: z.enum(['github', 'gitlab', 'bitbucket']).optional(),
  githubIntegrationId: z.string().optional(),
  bitbucketWorkspaceUuid: z.string().optional(),
  bitbucketRepositoryUuid: z.string().optional(),

  // Execution params
  prompt: z.string().optional(),
  mode: z.string().optional(),
  model: z.string().optional(),
  variant: z.string().optional(),
  autoCommit: z.boolean().optional(),
  upstreamBranch: z.string().optional(),
  branchName: z.string().optional(),

  runtimeAgents: z
    .array(
      z.object({
        slug: z.string(),
        name: z.string(),
        mode: z.enum(['primary', 'subagent', 'all']).optional(),
        hidden: z.boolean().optional(),
        disable: z.boolean().optional(),
        model: z.string().optional(),
        variant: z.string().optional(),
      })
    )
    .optional(),

  execution: cloudAgentExecutionStatusSchema,

  environment: z
    .object({ environmentId: z.string(), configurationRevision: z.number().int() })
    .optional(),
  latestPreparation: z
    .object({
      status: z.enum(['running', 'completed', 'failed']),
      startedAt: z.number(),
      completedAt: z.number().optional(),
      setupDurationMs: z.number().int().nonnegative().optional(),
      safeError: z.string().optional(),
    })
    .optional(),
  egress: z
    .object({
      mode: z.enum(['unrestricted', 'allowlist']),
      allowlist: z.array(z.string()).optional(),
      audit: z.boolean(),
    })
    .optional(),

  // Lifecycle timestamps
  preparedAt: z.number().optional(),
  initiatedAt: z.number().optional(),

  // Route readiness for terminal ownership.
  routeReady: z.boolean().optional(),

  // Session Sync refused hosted storage for this chat, so its history cannot be saved.
  hostedStorageLimit: z.boolean().optional(),

  // Callback configuration is intentionally NOT exposed: its stored target may
  // carry service-to-service auth headers.

  // Initial message ID for correlation
  initialMessageId: cloudAgentMessageIdSchema.optional(),

  // Versioning
  timestamp: z.number(),
  version: z.number(),

  /** Durability watermark: newest persisted event ID from the session event log. */
  latestEventId: z.number().int().positive().nullable().optional(),
});
export type CloudAgentGetSessionOutput = z.infer<typeof cloudAgentGetSessionOutputSchema>;

export const cloudAgentMessageResultPreparationSchema = z.object({
  status: z.enum(['running', 'completed', 'failed']),
  failedStepLabel: z.string().optional(),
  reason: z.string().max(CLOUD_AGENT_SAFE_FAILURE_MESSAGE_MAX_LENGTH).optional(),
});

export const cloudAgentMessageResultAssistantSchema = z.object({
  messageId: z.string(),
  text: z.string().optional(),
});

export const cloudAgentGetMessageResultOutputSchema = z.object({
  cloudAgentSessionId: cloudAgentWorkspaceSessionIdSchema,
  messageId: cloudAgentMessageIdSchema,
  status: z.enum(['queued', 'running', 'completed', 'failed', 'interrupted']),
  createdAt: z.number(),
  queuedAt: z.number().optional(),
  acceptedAt: z.number().optional(),
  terminalAt: z.number().optional(),
  completionSource: SessionMessageCompletionSourceSchema.optional(),
  failure: CloudAgentSafeFailureSchema.extend({ retryable: z.boolean() }).optional(),
  gateResult: z.enum(['pass', 'fail']).optional(),
  branch: z.string().optional(),
  preparation: cloudAgentMessageResultPreparationSchema.optional(),
  assistant: cloudAgentMessageResultAssistantSchema.optional(),
});
export type CloudAgentGetMessageResultOutput = z.infer<
  typeof cloudAgentGetMessageResultOutputSchema
>;

export const cloudAgentInterruptSessionOutputSchema = z.object({
  success: z.boolean(),
  message: z.string(),
  /** Whether matching processes were found by pkill/sandbox API */
  processesFound: z.boolean(),
});
export type CloudAgentInterruptSessionOutput = z.infer<
  typeof cloudAgentInterruptSessionOutputSchema
>;
