import { z } from 'zod';
import { agentVisibilityModeSchema } from './agent-permissions';

/**
 * Canonical sandbox egress modes, shared by the database, Cloud Agent worker,
 * setup service, and web routers.
 */
export const EGRESS_MODES = ['unrestricted', 'allowlist'] as const;

export const egressModeSchema = z.enum(EGRESS_MODES);

export type EgressMode = z.infer<typeof egressModeSchema>;

/**
 * Canonical Cloud Agent execution statuses, shared by the Cloud Agent worker
 * and web routers.
 */
export const CLOUD_AGENT_EXECUTION_STATUSES = [
  'pending',
  'running',
  'completed',
  'failed',
  'interrupted',
] as const;

export const CloudAgentExecutionStatusSchema = z.enum(CLOUD_AGENT_EXECUTION_STATUSES);

export type CloudAgentExecutionStatus = z.infer<typeof CloudAgentExecutionStatusSchema>;

/**
 * Canonical execution health statuses projected onto a session's current
 * message-native activity.
 */
export const CLOUD_AGENT_EXECUTION_HEALTH_STATUSES = ['healthy', 'stale', 'unknown'] as const;

export const CloudAgentExecutionHealthSchema = z.enum(CLOUD_AGENT_EXECUTION_HEALTH_STATUSES);

export type CloudAgentExecutionHealth = z.infer<typeof CloudAgentExecutionHealthSchema>;

/**
 * Compatibility activity object returned for a session's current
 * message-native work, shared by the Cloud Agent worker and web routers.
 */
export const CloudAgentExecutionStatusEntrySchema = z.object({
  id: z.string().describe('Compatibility identity for current message-native work'),
  status: CloudAgentExecutionStatusSchema.describe('Current message-native activity status'),
  startedAt: z.number().describe('Compatibility activity timestamp'),
  lastHeartbeat: z
    .number()
    .nullable()
    .describe('Legacy compatibility field; always null in the message-native projection'),
  processId: z
    .string()
    .nullable()
    .describe('Legacy compatibility field; always null in the message-native projection'),
  error: z
    .string()
    .nullable()
    .describe('Legacy compatibility field; always null in the message-native projection'),
  health: CloudAgentExecutionHealthSchema.describe(
    'Health status: healthy (<1min heartbeat), unknown (1-10min), stale (>10min)'
  ),
});

export const CloudAgentExecutionStatusProjectionSchema =
  CloudAgentExecutionStatusEntrySchema.nullable().describe(
    'Current message-native activity projection (null if none)'
  );

export type CloudAgentExecutionStatusProjection = z.infer<
  typeof CloudAgentExecutionStatusProjectionSchema
>;

/**
 * Canonical message-result statuses, shared by the Cloud Agent worker,
 * web routers, and the MCP Tasks bridge.
 */
export const CLOUD_AGENT_MESSAGE_RESULT_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
  'interrupted',
] as const;

export const CloudAgentMessageResultStatusSchema = z.enum(CLOUD_AGENT_MESSAGE_RESULT_STATUSES);

export type CloudAgentMessageResultStatus = z.infer<typeof CloudAgentMessageResultStatusSchema>;

/**
 * Fields shared by the Cloud Agent worker and web routers for a message-result
 * read. Endpoint-specific identity and strictness rules are layered on top by
 * each consumer.
 */
export const CloudAgentMessageResultBaseOutputSchema = z.object({
  status: CloudAgentMessageResultStatusSchema,
  createdAt: z.number(),
  queuedAt: z.number().optional(),
  acceptedAt: z.number().optional(),
  terminalAt: z.number().optional(),
  gateResult: z.enum(['pass', 'fail']).optional(),
  branch: z.string().optional(),
  assistant: z
    .object({
      messageId: z.string(),
      text: z.string().optional(),
    })
    .optional(),
});

/**
 * Canonical runtime agent metadata, shared by the Cloud Agent worker, SDK
 * session metadata, and web session outputs.
 */
export const CloudRuntimeAgentSchema = z.object({
  slug: z.string(),
  name: z.string(),
  mode: agentVisibilityModeSchema.optional(),
  hidden: z.boolean().optional(),
  disable: z.boolean().optional(),
  model: z.string().optional(),
  variant: z.string().optional(),
});

export type CloudRuntimeAgent = z.infer<typeof CloudRuntimeAgentSchema>;

export const CloudRuntimeAgentsSchema = z.array(CloudRuntimeAgentSchema).optional();

export type CloudRuntimeAgents = z.infer<typeof CloudRuntimeAgentsSchema>;

/**
 * Shared sanitized session output fields projected by the Cloud Agent worker
 * and web routers. Excludes the worker's internal `updateCursor` event-log
 * offset; the worker adds that field at its own boundary.
 */
export const CloudAgentSessionOutputSchema = z.object({
  // Session identifiers
  sessionId: z.string().describe('Cloud-agent session ID'),
  kiloSessionId: z.string().optional().describe('Kilo CLI session ID'),
  userId: z.string().describe('Owner user ID'),
  orgId: z.string().optional().describe('Organization ID if applicable'),
  sandboxId: z
    .string()
    .optional()
    .describe('Sandbox ID (hashed format like usr-abc123...) for correlating with Cloudflare logs'),
  environmentId: z.string().uuid().optional().describe('Environment used to create the workspace'),
  title: z.string().nullable().optional(),
  totalCostMicrodollars: z.number().finite().nonnegative().nullable().optional(),
  createdOnPlatform: z.string().nullable().optional(),
  profileId: z.string().nullable().optional(),

  // Worktree ownership (present only for worktree sessions)
  worktreeId: z
    .string()
    .nullable()
    .optional()
    .describe('Worktree ID when this session belongs to a shared worktree'),
  parentSessionId: z
    .string()
    .nullable()
    .optional()
    .describe('Parent Kilo session ID for a grouped worktree session (null when no group)'),
  cloudAgentSessionScopeId: z
    .string()
    .nullable()
    .optional()
    .describe('Cloud-agent session scope ID for a grouped worktree session (null when no group)'),
  parentCloudAgentSessionId: z
    .string()
    .optional()
    .describe('Canonical parent Cloud Agent session ID when this session was spawned by a parent'),

  // Repository info (no tokens)
  githubRepo: z.string().optional().describe('GitHub repository in org/repo format'),
  gitUrl: z.string().optional().describe('Generic git URL'),
  platform: z.enum(['github', 'gitlab', 'bitbucket']).optional().describe('Git platform type'),
  githubIntegrationId: z
    .string()
    .optional()
    .describe('GitHub integration ID selected for this repository (no credentials)'),
  bitbucketWorkspaceUuid: z
    .string()
    .optional()
    .describe('Bitbucket workspace UUID selected for this repository'),
  bitbucketRepositoryUuid: z
    .string()
    .optional()
    .describe('Bitbucket repository UUID selected for this repository'),

  // Execution params
  prompt: z.string().optional().describe('Task prompt'),
  mode: z.string().optional().describe('Execution mode (built-in or custom slug)'),
  model: z.string().optional().describe('AI model'),
  variant: z.string().optional().describe('Thinking effort variant'),
  autoCommit: z.boolean().optional().describe('Auto-commit setting'),
  upstreamBranch: z.string().optional().describe('Upstream branch name'),
  branchName: z.string().optional().describe('Assigned workspace branch name'),

  runtimeAgents: CloudRuntimeAgentsSchema.describe(
    'Custom agents installed on this session, including picker visibility and model overrides'
  ),

  execution: CloudAgentExecutionStatusProjectionSchema,

  // Facts a setup authority reads back from the session it started: the
  // admitted environment revision, the latest preparation outcome and the
  // egress policy. They are optional because older sessions recorded none.
  environment: z
    .object({
      environmentId: z.string(),
      configurationRevision: z.number().int(),
    })
    .optional()
    .describe('The admitted repository environment and the revision it resolved'),
  latestPreparation: z
    .object({
      status: z.enum(['running', 'completed', 'failed']),
      startedAt: z.number(),
      completedAt: z.number().optional(),
      setupDurationMs: z.number().int().nonnegative().optional(),
      safeError: z.string().optional(),
    })
    .optional()
    .describe('The most recent workspace preparation attempt'),
  egress: z
    .object({
      mode: egressModeSchema,
      allowlist: z.array(z.string()).optional(),
      audit: z.boolean(),
    })
    .optional()
    .describe('The admitted egress policy and whether auditing is on'),

  // Lifecycle timestamps (critical for idempotency)
  preparedAt: z.number().optional().describe('Timestamp when session was prepared'),
  initiatedAt: z.number().optional().describe('Timestamp when session was initiated'),

  // Route readiness for terminal ownership: control-plane sessions report
  // whether their route view is `ready`; legacy sessions report whether they
  // have been prepared. Consumers must not infer readiness from `preparedAt` or
  // `initiatedAt`, which persist across route loss.
  routeReady: z
    .boolean()
    .optional()
    .describe('Whether the session currently has a ready route that can own a terminal'),

  // Session Sync refused the hosted row because the tenant's storage budget is exhausted, so the
  // chat's history cannot be saved. The reading surface shows the user this reason.
  hostedStorageLimit: z
    .boolean()
    .optional()
    .describe('Whether Session Sync refused hosted storage for this session'),

  initialMessageId: z.string().optional(),

  timestamp: z.number().describe('Last update timestamp'),
  version: z.number().describe('Metadata version for cache invalidation'),

  // Latest persisted event ID from the Cloud Agent event log. Used as a
  // durability watermark: numeric and present after at least one event has
  // been persisted. Null when no events exist or the session has no events yet.
  latestEventId: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .describe('Latest persisted event ID, or null when no events exist'),
});

/**
 * Runtime-neutral Cloud Agent task read contracts consumed by the MCP Tasks
 * bridge. Loose object schemas preserve forward compatibility with fields
 * added by newer Cloud Agent deployments.
 */
export const CloudAgentTaskListChildSessionsOutputSchema = z.looseObject({
  sessions: z.array(
    z.looseObject({
      cloudAgentSessionId: z.string().min(1),
      initialMessageId: z.string().optional(),
      worktreeId: z.string().optional(),
    })
  ),
  nextCursor: z.string().optional(),
});

export const CloudAgentTaskGetSessionOutputSchema = z.looseObject({
  sessionId: z.string().min(1),
  title: z.string().nullable().optional(),
  initialMessageId: z.string().optional(),
  execution: z
    .looseObject({
      id: z.string(),
      status: CloudAgentExecutionStatusSchema,
      startedAt: z.number(),
      lastHeartbeat: z.number().nullable(),
      error: z.string().nullable(),
    })
    .nullable()
    .optional(),
});

export const CloudAgentTaskGetMessageResultOutputSchema = z.looseObject({
  cloudAgentSessionId: z.string().min(1),
  messageId: z.string().min(1),
  status: CloudAgentMessageResultStatusSchema,
  createdAt: z.number().optional(),
  queuedAt: z.number().optional(),
  acceptedAt: z.number().optional(),
  terminalAt: z.number().optional(),
  assistant: z
    .looseObject({
      messageId: z.string().optional(),
      text: z.string().optional(),
    })
    .optional(),
  failure: z
    .looseObject({
      stage: z.string(),
      code: z.string(),
      retryable: z.boolean(),
      attempts: z.number().optional(),
    })
    .optional(),
});

export const CloudAgentTaskInterruptSessionOutputSchema = z.looseObject({
  success: z.boolean().optional(),
  message: z.string().optional(),
});

export const CloudAgentTaskGetSessionMessagesPageOutputSchema = z.looseObject({
  messages: z.array(z.record(z.string(), z.unknown())).optional(),
});

export const CloudAgentPendingQuestionItemSchema = z.looseObject({
  question: z.string().optional(),
  header: z.string().optional(),
  multiple: z.boolean().optional(),
  custom: z.boolean().optional(),
  options: z
    .array(
      z.looseObject({
        label: z.string(),
        description: z.string().optional(),
      })
    )
    .optional(),
});

export const CloudAgentPendingInteractionEntrySchema = z.looseObject({
  id: z.string().min(1).optional(),
  questionId: z.string().min(1).optional(),
  interactionId: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
  kind: z.string().optional(),
  type: z.string().optional(),
  questions: z.array(CloudAgentPendingQuestionItemSchema).optional(),
});
