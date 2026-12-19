import * as z from 'zod';
import { setupCommandsSchema } from '@kilocode/cloud-agent-profile/setup-script';
import { egressPolicySchema } from '@kilocode/worker-utils/egress-allowlist';
import {
  getSandboxAllocation,
  sandboxAllocationInputSchema,
  sandboxAllocationSchema,
} from '@kilocode/worker-utils/sandbox-allocation';
import {
  clientKiloSessionIdSchema,
  cloudAgentWorktreeIdSchema,
  sessionIdSchema as kiloSessionIdSchema,
} from '@kilocode/session-ingest-contracts';
import { worktreeFileQuerySchema } from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import { cloudAgentPromptSchema } from '@kilocode/worker-utils/cloud-agent-authority';
import {
  sessionIdSchema,
  githubRepoSchema,
  gitUrlSchema,
  envVarsSchema,
  parseCanonicalBitbucketCloneUrl,
} from '../types.js';
import {
  MCPServerConfigSchema,
  MCPSecretValueSchema,
  branchNameSchema,
  modelIdSchema,
  EncryptedSecretEnvelopeSchema,
  EncryptedSecretsSchema,
  CallbackTargetSchema,
  AttachmentsSchema,
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  RuntimeSkillSchema,
  RuntimeSkillsSchema,
  RuntimeAgentSchema,
  RuntimeAgentsSchema,
  RuntimeKiloCommandsSchema,
} from '../persistence/schemas.js';
import { AgentModeSchema, AgentVariantSchema, BUILTIN_AGENT_MODES, Limits } from '../schema.js';
import { MESSAGE_ID_FORMAT_DESCRIPTION, MESSAGE_ID_PATTERN } from '../session/message-id.js';
import { SessionMessageCompletionSourceSchema } from '../session/session-message-state.js';
import {
  SAFE_FAILURE_MESSAGE_MAX_LENGTH,
  SafeFailureProjectionSchema,
} from '../session/safe-failure-projection.js';
import { SandboxStatusSessionIdSchema } from '../shared/sandbox-status.js';
import {
  canonicalOrganizationId,
  canonicalOrganizationIdSchema,
  canonicalOrganizationUuidSchema,
} from '../shared/organization-id.js';
import { GetEgressAuditInputSchema } from '../shared/egress-audit.js';
import { mcpServersRecordSchema } from '../shared/prepare-session-limits.js';
import { bitbucketReviewTargetSchema } from '../shared/bitbucket-review-target.js';

export { GetEgressAuditResponseSchema as GetEgressAuditOutput } from '../shared/egress-audit.js';
export type { GetEgressAuditResponse } from '../shared/egress-audit.js';
export { SandboxStatusSnapshotSchema as GetSandboxStatusOutput } from '../shared/sandbox-status.js';
export type { SandboxStatusSnapshot as GetSandboxStatusResponse } from '../shared/sandbox-status.js';

// Re-export schemas from types.ts and persistence/schemas.ts for convenience
export { sessionIdSchema, githubRepoSchema, gitUrlSchema, envVarsSchema };
export { MCPServerConfigSchema, MCPSecretValueSchema, branchNameSchema, modelIdSchema };
export { AgentModeSchema, Limits };
export {
  EncryptedSecretEnvelopeSchema,
  EncryptedSecretsSchema,
  CallbackTargetSchema,
  AttachmentsSchema,
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  RuntimeSkillSchema,
  RuntimeSkillsSchema,
  RuntimeAgentSchema,
  RuntimeAgentsSchema,
};

export const MessageIdSchema = z.string().regex(MESSAGE_ID_PATTERN, MESSAGE_ID_FORMAT_DESCRIPTION);

/** A resolved git commit: SHA-1 (40) or SHA-256 (64) lowercase hex. */
export const commitShaSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'Expected a 40 or 64 character hex commit SHA');

const StackedWorkspaceFields = {
  baseBranch: branchNameSchema
    .optional()
    .describe('Branch the new working branch is created from and the pull request base'),
  baseSha: commitShaSchema
    .optional()
    .describe('Exact commit the new working branch starts from, resolved server-side'),
  parentWorktreeId: cloudAgentWorktreeIdSchema
    .optional()
    .describe('Parent worktree this workspace is stacked on'),
};

const ManagedSandboxAllocationInput = sandboxAllocationInputSchema.transform((request, ctx) => {
  const allocation = getSandboxAllocation(request);
  if (allocation === undefined) {
    ctx.addIssue({ code: 'custom', message: 'Sandbox allocation is not available' });
    return z.NEVER;
  }
  return allocation;
});

// Re-export types
export type {
  EncryptedSecretEnvelope,
  EncryptedSecrets,
  MCPSecretValue,
} from '../persistence/schemas.js';
export type { RuntimeSkillInput, RuntimeAgentInput } from '../persistence/schemas.js';

/**
 * Flexible mode slug — built-in agent enum value, `custom`, or any slug
 * referenced by the session's `runtimeAgents`. Cross-validation against the
 * runtime modes happens in each handler against the DO state.
 */
export const ModeSlugSchema = z
  .string()
  .min(1)
  .max(Limits.MAX_RUNTIME_AGENT_SLUG_LENGTH)
  .regex(/^[a-z][a-z0-9-]*$/, 'Mode slug must start with a letter');

/** True when the slug is a built-in agent mode (including `custom`). */
export function isBuiltinMode(slug: string): boolean {
  return BUILTIN_AGENT_MODES.has(slug);
}

/** Thinking-effort variant for a model; the shared bound lives in `../schema.js`. */
export { AgentVariantSchema };

export type Attachments = z.infer<typeof AttachmentsSchema>;

const AttachmentFieldsSchema = {
  attachments: AttachmentsSchema.optional().describe(
    'Optional file attachments to download from R2 to the sandbox'
  ),
};

/**
 * Reject a prompt that is empty or whitespace-only when there are no
 * `attachments.files`. Command turns have no prompt and must skip this rule at
 * the call site.
 */
function rejectEmptyPromptWithoutAttachments(
  data: {
    prompt?: unknown;
    attachments?: { files?: unknown[] } | undefined;
  },
  ctx: z.RefinementCtx,
  path: (string | number)[] = ['prompt']
): void {
  const prompt = typeof data.prompt === 'string' ? data.prompt : '';
  if (prompt.trim().length > 0) return;
  if ((data.attachments?.files?.length ?? 0) > 0) return;
  ctx.addIssue({ code: 'custom', path, message: 'Prompt is required' });
}

/**
 * Base prompt payload schema used by all execution endpoints.
 * Contains the essential fields for Kilocode execution.
 */
export const PromptPayload = z.object({
  prompt: z.string().min(1, 'Prompt is required').describe('The task prompt for Kilo Code'),
  mode: ModeSlugSchema.describe(
    'Kilo Code execution mode (built-in slug or a custom slug from runtimeAgents)'
  ),
  model: modelIdSchema.describe('AI model to use (required)'),
  variant: AgentVariantSchema.optional(),
});

/**
 * Discriminated prompt and slash-command payload variants retained by the
 * request schema. Endpoint-specific schemas below narrow accepted branches.
 */
export const PromptSendPayload = z.object({
  type: z.literal('prompt'),
  prompt: z.string().min(1, 'Prompt is required'),
  mode: ModeSlugSchema,
  model: modelIdSchema,
  variant: AgentVariantSchema.optional(),
});

/**
 * Send-only flat prompt payload. Allows an empty prompt when attachments are
 * present; the empty-prompt refine runs on the input, not on this field.
 * Used only by `SendMessageV2FlatInput`.
 */
export const FollowUpPromptPayload = PromptPayload.extend({ prompt: z.string() });

/**
 * Send-only discriminated prompt payload clone. Allows an empty prompt when
 * attachments are present. Used only by `SendMessageV2PromptPayloadInput`.
 */
export const FollowUpPromptSendPayload = PromptSendPayload.extend({ prompt: z.string() });

export const CommandSendPayload = z.object({
  type: z.literal('command'),
  command: z.string().min(1, 'Command name is required'),
  /** Verbatim args. Kilo expands $1/$2/$ARGUMENTS server-side. */
  arguments: z.string().default(''),
  mode: ModeSlugSchema.optional(),
  model: modelIdSchema.optional(),
  variant: AgentVariantSchema.optional(),
});

export const SendMessageV2Payload = z.discriminatedUnion('type', [
  PromptSendPayload,
  CommandSendPayload,
]);

export type InitialExecutionPayload = z.infer<typeof SendMessageV2Payload>;

/**
 * Shared validation: ensure exactly one of githubRepo or gitUrl is provided.
 * Used in .refine() for input schemas that support both git sources.
 */
export function validateGitSource<T extends { githubRepo?: unknown; gitUrl?: unknown }>(
  data: T
): boolean {
  const hasGithubRepo = !!data.githubRepo;
  const hasGitUrl = !!data.gitUrl;
  return (hasGithubRepo || hasGitUrl) && !(hasGithubRepo && hasGitUrl);
}

export function codeReviewIdFromCallbackTarget(
  callbackTarget: { url: string } | undefined
): string | null {
  if (!callbackTarget) return null;
  try {
    const pathname = new URL(callbackTarget.url).pathname;
    const match = /^\/api\/internal\/code-review-status\/([A-Za-z0-9_-]{1,128})$/.exec(pathname);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

const requiresAppendSystemPrompt = (data: {
  mode?: string | null;
  appendSystemPrompt?: string | null;
}) => data.mode !== 'custom' || Boolean(data.appendSystemPrompt?.trim());

function validateModeAgainstInlineRuntimeAgents(
  data: { mode?: string | null; runtimeAgents?: Array<{ slug: string }> },
  ctx: z.RefinementCtx
): void {
  if (data.mode === null || data.mode === undefined) return;
  if (isBuiltinMode(data.mode)) return;
  if (data.runtimeAgents !== undefined) {
    const slugs = new Set(data.runtimeAgents.map(a => a.slug));
    if (!slugs.has(data.mode)) {
      ctx.addIssue({
        code: 'custom',
        path: ['mode'],
        message: `Mode "${data.mode}" is not a built-in slug and does not match any runtimeAgents[].slug in this payload`,
      });
    }
  }
}

function requiresAppendSystemPromptGrouped(data: {
  agent?: { mode?: string | null } | null;
  profile?: { overrides?: { appendSystemPrompt?: string | null } } | null;
}): boolean {
  if (data.agent?.mode !== 'custom') return true;
  return Boolean(data.profile?.overrides?.appendSystemPrompt?.trim());
}

function validateModeAgainstInlineRuntimeAgentsGrouped(
  data: {
    agent?: { mode?: string | null } | null;
    profile?: { overrides?: { runtimeAgents?: Array<{ slug: string }> } } | null;
  },
  ctx: z.RefinementCtx
): void {
  const mode = data.agent?.mode;
  if (mode === null || mode === undefined) return;
  if (isBuiltinMode(mode)) return;
  const runtimeAgents = data.profile?.overrides?.runtimeAgents;
  if (runtimeAgents !== undefined) {
    const slugs = new Set(runtimeAgents.map(a => a.slug));
    if (!slugs.has(mode)) {
      ctx.addIssue({
        code: 'custom',
        path: ['agent', 'mode'],
        message: `Mode "${mode}" is not a built-in slug and does not match any runtimeAgents[].slug in this payload`,
      });
    }
  }
}

/**
 * Input schema for initiateFromKilocodeSessionV2 with prepared sessions.
 * All execution parameters come from DO metadata.
 */
export const InitiateFromPreparedSessionInput = z
  .object({
    cloudAgentSessionId: sessionIdSchema.describe('Cloud-agent session ID from prepareSession'),
    discordRunStream: z.literal(true).optional(),
  })
  .strict();

/**
 * V2 input schema for sendMessageV2 endpoint.
 * Uses cloudAgentSessionId naming for consistency with prepare/initiate V2.
 */
const SendMessageV2Options = z.object({
  cloudAgentSessionId: sessionIdSchema.describe(
    'Cloud agent session ID (required for V2 endpoints)'
  ),
  autoCommit: z.boolean().optional().describe('Automatically commit changes after execution'),
  condenseOnComplete: z
    .boolean()
    .optional()
    .describe('Automatically condense context after execution completes'),
  githubToken: z
    .string()
    .optional()
    .describe(
      'Deprecated compatibility field. Accepted for older clients but ignored; GitHub credentials are managed by the server.'
    ),
  gitToken: z
    .string()
    .optional()
    .describe(
      'Deprecated compatibility field. Accepted for older clients but ignored; provider credentials are managed by the server.'
    ),
  ...AttachmentFieldsSchema,
  messageId: MessageIdSchema.nullish().describe('Optional message ID for correlating the request'),
});

const SendMessageV2FlatInput = SendMessageV2Options.extend(FollowUpPromptPayload.shape);
const SendMessageV2PromptPayloadInput = SendMessageV2Options.extend({
  payload: FollowUpPromptSendPayload,
});
const SendMessageV2CommandPayloadInput = SendMessageV2Options.extend({
  payload: CommandSendPayload,
});

export const SendMessageV2Input = z
  .union([
    SendMessageV2FlatInput,
    SendMessageV2PromptPayloadInput,
    SendMessageV2CommandPayloadInput,
  ])
  .superRefine((input, ctx) => {
    if ('payload' in input) {
      if (input.payload.type === 'command') {
        if (input.attachments !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['attachments'],
            message: 'Attachments cannot be attached to slash commands',
          });
        }
        return;
      }
      rejectEmptyPromptWithoutAttachments(
        { prompt: input.payload.prompt, attachments: input.attachments },
        ctx,
        ['payload', 'prompt']
      );
      return;
    }
    rejectEmptyPromptWithoutAttachments(
      { prompt: input.prompt, attachments: input.attachments },
      ctx,
      ['prompt']
    );
  })
  .transform(input => {
    if ('payload' in input && input.payload.type === 'prompt') {
      const { payload, ...options } = input;
      return {
        ...options,
        prompt: payload.prompt,
        mode: payload.mode,
        model: payload.model,
        variant: payload.variant,
      };
    }

    return input;
  });

export type SendMessageV2InputPayload = z.infer<typeof SendMessageV2Payload>;

export const PtyIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid PTY ID format');

export const TerminalSizeSchema = z.object({
  cols: z.number().int().min(2).max(500),
  rows: z.number().int().min(2).max(200),
});

export const TerminalPtySchema = z.object({
  id: PtyIdSchema,
  title: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  status: z.enum(['running', 'exited']),
  pid: z.number().int(),
});

export const CreateTerminalInput = z
  .object({
    cloudAgentSessionId: sessionIdSchema.describe('Cloud-agent session ID to open a terminal for'),
  })
  .extend(TerminalSizeSchema.partial().shape)
  .refine(data => (data.cols === undefined) === (data.rows === undefined), {
    message: 'cols and rows must be provided together',
  });

export const CreateTerminalOutput = z.object({
  pty: TerminalPtySchema,
});

export const ResizeTerminalInput = z
  .object({
    cloudAgentSessionId: sessionIdSchema.describe(
      'Cloud-agent session ID to resize a terminal for'
    ),
    ptyId: PtyIdSchema,
  })
  .extend(TerminalSizeSchema.shape);

export const ResizeTerminalOutput = z.object({
  pty: TerminalPtySchema,
});

export const CloseTerminalInput = z.object({
  cloudAgentSessionId: sessionIdSchema.describe('Cloud-agent session ID to close a terminal for'),
  ptyId: PtyIdSchema,
});

export const CloseTerminalOutput = z.object({
  success: z.boolean(),
});

/**
 * The environment the client selected: its id, and the branch of each
 * additional repository of a multi-repository environment. The server checks
 * both against the owner and the launch repository.
 */
const requestedEnvironmentSchema = z
  .object({
    id: z.string().uuid(),
    repositories: z
      .array(
        z
          .object({
            repoFullName: z.string().min(1).max(500),
            branch: branchNameSchema.optional(),
          })
          .strict()
      )
      .max(100)
      .optional(),
  })
  .strict()
  .describe(
    'Repository environment the client selected. The server verifies it belongs to the owner and contains the launch repository.'
  );

/**
 * Input schema for prepareSession endpoint.
 * Creates a session in "prepared" state for later initiation.
 * Used by backend-to-backend flows.
 *
 * Discriminated on `cloneFromKiloSessionId`: the non-clone variant keeps the
 * required `prompt` and the current optional initial fields, while the
 * clone-only variant requires a source and an operation key. It admits either
 * `autoInitiate: true` or a browser workspace continuation, without a turn.
 */
const PrepareSessionSharedFields = {
  githubAccessPurpose: z.enum(['workflow', 'agent']).optional(),
  allowUserAuthorization: z
    .boolean()
    .optional()
    .describe(
      'Allow resolving GitHub credentials with the session user’s own authorization when available'
    ),
  requestedEnvironment: requestedEnvironmentSchema.optional(),
  environmentSetupRunId: z.uuid().optional(),
  verificationOf: z.object({ runId: z.uuid() }).strict().optional(),
  requireEnvironmentChoice: z
    .literal(true)
    .optional()
    .describe(
      'Set by a client that can ask its user to choose. Several matching environments then fail the start with a conflict; without it they resolve to no environment.'
    ),
  mode: ModeSlugSchema.describe(
    'Kilo Code execution mode (built-in or custom slug from runtimeAgents)'
  ),
  model: modelIdSchema.describe('AI model to use'),
  variant: AgentVariantSchema.optional(),

  // Repository - one of these pairs required
  githubRepo: githubRepoSchema
    .optional()
    .describe('GitHub repository in format org/repo (mutually exclusive with gitUrl)'),
  githubIntegrationId: z
    .string()
    .uuid()
    .optional()
    .describe('GitHub platform integration ID that must authorize the selected repository'),
  githubRepositoryId: z
    .number()
    .int()
    .positive()
    .safe()
    .optional()
    .describe(
      'Internal: immutable GitHub repository ID set only by the Security Agent; sandbox credentials are then minted for this ID on every issue'
    ),
  githubToken: z
    .string()
    .optional()
    .describe(
      'Deprecated compatibility field. Accepted for older clients but ignored; GitHub credentials are managed by the server.'
    ),
  gitUrl: gitUrlSchema
    .optional()
    .describe('Generic git repository HTTPS URL (mutually exclusive with githubRepo)'),
  gitToken: z
    .string()
    .optional()
    .describe(
      'Git token for generic git repositories. Ignored when platform selects a managed provider.'
    ),
  platform: z
    .enum(['github', 'gitlab', 'bitbucket'])
    .optional()
    .describe('Git platform type for correct token/env var handling'),
  bitbucketWorkspaceUuid: z.string().uuid().optional(),
  bitbucketWorkspaceSlug: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+$/)
    .optional(),
  bitbucketRepositoryUuid: z.string().uuid().optional(),
  bitbucketRepositorySlug: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+$/)
    .optional(),
  bitbucketIntegrationId: z.string().uuid().optional(),
  bitbucketPullRequestId: bitbucketReviewTargetSchema.shape.pullRequestId.optional(),
  githubPullRequestNumber: z
    .number()
    .int()
    .positive()
    .safe()
    .optional()
    .describe('GitHub pull request number the code review must publish its summary to'),
  githubExpectedHeadSha: commitShaSchema
    .optional()
    .describe(
      'Exact GitHub pull request head commit the code review checks out when its pull ref is missing'
    ),
  gitlabMergeRequestIid: z
    .number()
    .int()
    .positive()
    .safe()
    .optional()
    .describe('GitLab merge request IID the code review must publish its summary to'),
  bitbucketExpectedHeadSha: bitbucketReviewTargetSchema.shape.expectedHeadSha.optional(),

  envVars: envVarsSchema.optional().describe('Environment variables to inject into the session'),
  encryptedSecrets: EncryptedSecretsSchema.optional().describe(
    'Encrypted secret env vars (from agent environment profiles). These are stored encrypted in the DO and decrypted only at execution time.'
  ),
  setupCommands: setupCommandsSchema
    .optional()
    .describe('Setup commands to run during session initialization'),
  mcpServers: mcpServersRecordSchema(MCPServerConfigSchema)
    .optional()
    .describe('MCP server configurations'),
  runtimeSkills: RuntimeSkillsSchema.optional().describe(
    'Runtime skills to materialize as SKILL.md files inside the sandbox'
  ),
  runtimeAgents: RuntimeAgentsSchema.optional().describe(
    'Custom kilo agents materialized into KILO_CONFIG_CONTENT.agent.<slug>'
  ),
  kiloCommands: RuntimeKiloCommandsSchema.optional().describe(
    'Custom slash commands materialized into KILO_CONFIG_CONTENT.command.<name>'
  ),
  upstreamBranch: branchNameSchema
    .optional()
    .describe('Optional upstream branch to checkout during session initialization'),
  ...StackedWorkspaceFields,
  autoCommit: z.boolean().optional().describe('Automatically commit changes after execution'),
  autoBranch: z
    .boolean()
    .optional()
    .describe('Create the session branch automatically; false uses the default branch'),
  condenseOnComplete: z
    .boolean()
    .optional()
    .describe('Automatically condense context after execution completes'),
  appendSystemPrompt: z
    .string()
    .max(10000)
    .optional()
    .describe('Custom text to append to the system prompt'),

  callbackTarget: CallbackTargetSchema.optional().describe(
    'Optional callback target configuration for execution completion notifications'
  ),

  kilocodeOrganizationId: canonicalOrganizationUuidSchema
    .optional()
    .describe('Organization ID (UUID, optional)'),

  // Profile resolution — cloud-agent-next resolves the profile stack
  // (repo binding + default + explicit override) server-side and stacks
  // the inline fields above as one more layer on top. All six collections
  // (envVars / setupCommands / encryptedSecrets / mcpServers /
  // runtimeSkills / runtimeAgents) follow the same precedence: inline
  // wins on collision with the profile-derived value.
  profileId: z
    .string()
    .uuid()
    .optional()
    .describe('Profile ID to resolve (repo binding + default still apply on top)'),
  ...AttachmentFieldsSchema,
  createdOnPlatform: z
    .string()
    .max(100)
    .optional()
    .describe('Platform that created this session (e.g. slack, code-review)'),
  clientProvenance: z.enum(['browser', 'mobile', 'agent-manager']).optional(),
  shallow: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Perform a shallow clone (depth: 1) for faster checkout and reduced disk usage. Useful when full git history is not needed.'
    ),
  gateThreshold: z
    .enum(['off', 'all', 'warning', 'critical'])
    .optional()
    .describe(
      'PR gate threshold — when not "off", the agent should evaluate findings and report gateResult in its callback'
    ),
  devcontainer: z
    .boolean()
    .refine(value => !value, { message: 'Devcontainer support has been retired' })
    .optional()
    .default(false)
    .describe('Deprecated; devcontainer requests are no longer supported'),
  sandboxAllocation: ManagedSandboxAllocationInput.optional().describe(
    'Select a provider account and instance type instead of default routing'
  ),
};

const PrepareSessionNonCloneVariant = z.object({
  prompt: cloudAgentPromptSchema.describe('The task prompt for Kilo Code'),
  kiloSessionId: clientKiloSessionIdSchema
    .optional()
    .describe(
      'Client-proposed Kilo session ID, so the client can show the session before prepare returns'
    ),
  initialMessageId: MessageIdSchema.optional().describe(
    'Initial message ID for correlation with external systems'
  ),
  /**
   * Old clients omit this field and keep the empty-session bootstrap; remove
   * the fallback only after old clients and prepared sessions expire.
   */
  cloneFromKiloSessionId: z.undefined().optional(),
  cloneUpToMessageId: z.undefined().optional(),
  workspaceContinuation: z.undefined().optional(),
  /**
   * When `true`, `prepareSession` also enqueues the initial user message
   * (mirroring the unified `start` endpoint) so callers that navigate
   * straight to the session UI after prepare — apps/web NewSessionPanel,
   * mobile session manager — don't need a separate
   * `initiateFromKilocodeSessionV2` round-trip. When omitted or `false`,
   * the caller is responsible for a follow-up
   * `initiateFromKilocodeSessionV2` (legacy two-step flow preserved for
   * services/code-review-infra and e2e tests that assert on the split).
   */
  autoInitiate: z
    .boolean()
    .optional()
    .describe(
      'When true, also queues the initial user message; preparation still runs lazily at first-message flush.'
    ),
  initialPayload: SendMessageV2Payload.optional().describe(
    'Discriminated initial execution payload - command variant allows starting a session with a slash command instead of a free-text prompt'
  ),
  operationKey: z
    .string()
    .uuid()
    .optional()
    .describe(
      'Client-generated UUID, stable across retries of one user intent. Admitted into the operation ledger only when autoInitiate is also true; otherwise ignored.'
    ),
  ...PrepareSessionSharedFields,
});

const PrepareSessionCloneVariant = z.object({
  /**
   * Clone-only prepare must not fabricate a synthetic initial turn: the copied
   * transcript is the session state and the destination waits for the user's
   * next prompt.
   */
  prompt: z.undefined().optional(),
  initialMessageId: z.undefined().optional(),
  initialPayload: z.undefined().optional(),
  cloneFromKiloSessionId: kiloSessionIdSchema.describe(
    'Source Kilo session ID to clone into this Cloud Agent session'
  ),
  cloneUpToMessageId: MessageIdSchema.optional().describe(
    'Inclusive cut: copy source messages up to and including this message ID; omit to copy the whole session'
  ),
  autoInitiate: z.literal(true).optional(),
  workspaceContinuation: z.literal(true).optional(),
  operationKey: z
    .string()
    .uuid()
    .describe('Client-generated UUID, stable across retries of one clone intent.'),
  ...PrepareSessionSharedFields,
});

export const PrepareSessionInput = z
  .union([PrepareSessionNonCloneVariant, PrepareSessionCloneVariant])
  .and(egressPolicySchema)
  .refine(validateGitSource, {
    message: 'Must provide either githubRepo or gitUrl, but not both',
    path: ['githubRepo'],
  })
  .superRefine((data, ctx) => {
    if (data.cloneFromKiloSessionId && !data.workspaceContinuation && !data.autoInitiate) {
      ctx.addIssue({
        code: 'custom',
        path: ['autoInitiate'],
        message: 'Clone requires autoInitiate',
      });
    }
    if (
      data.workspaceContinuation &&
      (data.autoInitiate !== undefined ||
        data.clientProvenance !== 'browser' ||
        data.createdOnPlatform !== 'cloud-agent-web' ||
        data.parentWorktreeId !== undefined ||
        data.cloneUpToMessageId !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['workspaceContinuation'],
        message: 'Workspace continuation requires a browser full clone into a new workspace',
      });
    }
    if (data.initialPayload?.type === 'prompt' && data.initialPayload.prompt.trim().length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['initialPayload', 'prompt'],
        message: 'Prompt is required',
      });
    }
    if (data.baseBranch !== undefined && data.upstreamBranch !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['baseBranch'],
        message: 'baseBranch cannot be combined with upstreamBranch',
      });
    }
    if (data.baseSha !== undefined && data.baseBranch === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['baseSha'],
        message: 'baseSha requires baseBranch',
      });
    }
    if (data.parentWorktreeId !== undefined && data.baseBranch === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['parentWorktreeId'],
        message: 'parentWorktreeId requires baseBranch',
      });
    }
    if (data.sandboxAllocation !== undefined && data.devcontainer) {
      ctx.addIssue({
        code: 'custom',
        path: ['sandboxAllocation'],
        message: 'Sandbox allocation cannot be combined with devcontainer',
      });
    }
    if (
      data.githubRepositoryId !== undefined &&
      (data.githubRepo === undefined ||
        data.githubIntegrationId === undefined ||
        (data.createdOnPlatform !== 'security-agent' &&
          data.createdOnPlatform !== 'security-remediation'))
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['githubRepositoryId'],
        message:
          'A GitHub repository ID is only accepted from the Security Agent with a GitHub integration',
      });
    }

    if (data.githubIntegrationId !== undefined && data.githubRepo === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['githubIntegrationId'],
        message: 'GitHub integration identity is only valid for GitHub repositories',
      });
    }

    if (data.allowUserAuthorization === true && data.githubRepo === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowUserAuthorization'],
        message: 'GitHub user authorization is only valid for GitHub repositories',
      });
    }

    if (data.githubExpectedHeadSha !== undefined && data.githubRepo === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['githubExpectedHeadSha'],
        message: 'GitHub expected head commit is only valid for GitHub repositories',
      });
    }

    if (data.gitlabMergeRequestIid !== undefined) {
      if (data.platform !== 'gitlab') {
        ctx.addIssue({
          code: 'custom',
          path: ['gitlabMergeRequestIid'],
          message: 'GitLab merge request identity is only valid for GitLab repositories',
        });
      } else if (data.createdOnPlatform !== 'code-review') {
        ctx.addIssue({
          code: 'custom',
          path: ['gitlabMergeRequestIid'],
          message: 'GitLab merge request identity is only valid for a GitLab code review',
        });
      }
    }

    const hasBitbucketIds =
      data.bitbucketWorkspaceUuid !== undefined && data.bitbucketRepositoryUuid !== undefined;
    if (
      (data.bitbucketWorkspaceUuid === undefined) !==
      (data.bitbucketRepositoryUuid === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['bitbucketWorkspaceUuid'],
        message: 'Bitbucket workspace and repository UUIDs must be provided together',
      });
    }
    if ((data.platform === 'bitbucket') !== hasBitbucketIds) {
      ctx.addIssue({
        code: 'custom',
        path: ['platform'],
        message: 'Bitbucket identity is required only for Bitbucket repositories',
      });
    }

    const bitbucketReviewFields = [
      data.bitbucketWorkspaceSlug,
      data.bitbucketRepositorySlug,
      data.bitbucketIntegrationId,
      data.bitbucketPullRequestId,
      data.bitbucketExpectedHeadSha,
    ];
    const hasAnyBitbucketReviewField = bitbucketReviewFields.some(value => value !== undefined);
    const hasCompleteBitbucketReviewContext = bitbucketReviewFields.every(
      value => value !== undefined
    );
    const isBitbucketCodeReview =
      data.createdOnPlatform === 'code-review' && data.platform === 'bitbucket';

    if (isBitbucketCodeReview) {
      if (!hasCompleteBitbucketReviewContext) {
        ctx.addIssue({
          code: 'custom',
          path: ['bitbucketIntegrationId'],
          message: 'Complete Bitbucket review context is required for Bitbucket code review',
        });
      }
      if (!data.kilocodeOrganizationId) {
        ctx.addIssue({
          code: 'custom',
          path: ['kilocodeOrganizationId'],
          message: 'Bitbucket code review requires an organization ID',
        });
      }
      const canonicalRepository = data.gitUrl ? parseCanonicalBitbucketCloneUrl(data.gitUrl) : null;
      if (!canonicalRepository) {
        ctx.addIssue({
          code: 'custom',
          path: ['gitUrl'],
          message: 'Bitbucket code review requires a canonical Bitbucket Cloud clone URL',
        });
      } else if (
        canonicalRepository.workspaceSlug !== data.bitbucketWorkspaceSlug ||
        canonicalRepository.repositorySlug !== data.bitbucketRepositorySlug
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['gitUrl'],
          message: 'Bitbucket code review clone URL must match its workspace and repository slugs',
        });
      }
      if (!codeReviewIdFromCallbackTarget(data.callbackTarget)) {
        ctx.addIssue({
          code: 'custom',
          path: ['callbackTarget'],
          message: 'Bitbucket code review requires a canonical code-review callback target',
        });
      }
    } else if (hasAnyBitbucketReviewField) {
      ctx.addIssue({
        code: 'custom',
        path: ['bitbucketIntegrationId'],
        message: 'Bitbucket review context is only valid for Bitbucket code review',
      });
    }
  })
  .refine(requiresAppendSystemPrompt, {
    message: 'appendSystemPrompt is required when mode is custom',
    path: ['appendSystemPrompt'],
  })
  .superRefine(validateModeAgainstInlineRuntimeAgents);

/** Output schema for prepareSession endpoint */
export const PrepareSessionOutput = z.object({
  cloudAgentSessionId: z.string().describe('The generated cloud-agent session ID'),
  kiloSessionId: z.string().describe('The Kilo CLI session ID'),
  worktreeId: cloudAgentWorktreeIdSchema
    .optional()
    .describe('Use this ID to stack another worker workspace on this session.'),
  replayed: z
    .boolean()
    .optional()
    .describe(
      'True when this response is a ledger replay of an already-settled create with the same operationKey'
    ),
});

/**
 * Input schema for the unified `start` endpoint.
 *
 * `start` is the collapsed replacement for the legacy
 * `prepareSession + initiateFromKilocodeSessionV2` pair. After the external
 * ownership row is created, one Durable Object command registers metadata and
 * attempts durable initial-turn admission; the alarm-driven flusher delivers
 * an admitted message once preparation completes. If admission is rejected
 * after metadata registration, the endpoint fails and attempts best-effort
 * `onlyIfEmpty` deletion of the external ownership row. Retried transport errors
 * reuse the canonical message identity; unrecovered unknown outcomes retain state
 * and may require operational cleanup because the DO commit result is unknown.
 * This contract claims neither a distributed transaction nor an unimplemented
 * cross-record DO storage transaction.
 *
 * The input schema is intentionally a subset of `PrepareSessionInput`.
 * Refinements are shared so validation rules stay aligned.
 */
/**
 * Repository input for the new grouped `start` API.
 *
 * Discriminated by hosting provider:
 * - `github`: uses `repo` (org/repo); cloud-agent-next resolves tokens.
 * - `gitlab`: uses clone `url`; cloud-agent-next resolves managed GitLab tokens.
 * - `git`: generic HTTPS clone URL with optional explicit token.
 */
export const RepositoryInputSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('github'),
    repo: githubRepoSchema.describe('GitHub repository in org/repo format'),
    githubIntegrationId: z
      .string()
      .uuid()
      .optional()
      .describe('GitHub platform integration ID that must authorize the selected repository'),
    branch: branchNameSchema.optional().describe('Branch to checkout'),
  }),
  z.object({
    type: z.literal('gitlab'),
    url: gitUrlSchema.describe('GitLab repository HTTPS URL'),
    githubIntegrationId: z.never().optional(),
    branch: branchNameSchema.optional().describe('Branch to checkout'),
  }),
  z.object({
    type: z.literal('bitbucket'),
    url: gitUrlSchema.describe('Bitbucket Cloud repository HTTPS URL'),
    workspaceUuid: z.string().uuid(),
    repositoryUuid: z.string().uuid(),
    bitbucketIntegrationId: z.string().uuid().optional(),
    githubIntegrationId: z.never().optional(),
    branch: branchNameSchema.optional().describe('Branch to checkout'),
  }),
  z.object({
    type: z.literal('git'),
    url: gitUrlSchema.describe('Git repository HTTPS URL'),
    token: z.string().optional().describe('Git authentication token'),
    githubIntegrationId: z.never().optional(),
    branch: branchNameSchema.optional().describe('Branch to checkout'),
  }),
]);

export type RepositoryInput = z.infer<typeof RepositoryInputSchema>;

/**
 * Profile input for the new grouped `start` API.
 *
 * `id` resolves a server-side profile; `overrides` are applied on top.
 */
export const ProfileInputSchema = z
  .object({
    id: z.string().uuid().optional().describe('Profile ID to resolve'),
    overrides: z
      .object({
        envVars: envVarsSchema.optional(),
        encryptedSecrets: EncryptedSecretsSchema.optional(),
        setupCommands: setupCommandsSchema.optional(),
        mcpServers: mcpServersRecordSchema(MCPServerConfigSchema).optional(),
        runtimeSkills: RuntimeSkillsSchema.optional(),
        runtimeAgents: RuntimeAgentsSchema.optional(),
        appendSystemPrompt: z.string().max(10000).optional(),
      })
      .optional(),
  })
  .optional();

export type ProfileInput = z.infer<typeof ProfileInputSchema>;

/**
 * Input schema for the unified `start` endpoint.
 *
 * `start` is the collapsed replacement for the legacy
 * `prepareSession + initiateFromKilocodeSessionV2` pair. Its Durable Object
 * receives registration plus canonical initial admission through one grouped
 * command after the external ownership prerequisite succeeds.
 */
export const StartSessionInput = z
  .object({
    operationKey: z.string().uuid().optional(),
    message: z
      .object({
        prompt: z.string().max(Limits.MAX_PROMPT_LENGTH),
        ...AttachmentFieldsSchema,
        id: MessageIdSchema.optional(),
      })
      .superRefine((message, ctx) =>
        rejectEmptyPromptWithoutAttachments(
          { prompt: message.prompt, attachments: message.attachments },
          ctx
        )
      ),
    agent: z.object({
      mode: ModeSlugSchema,
      model: modelIdSchema,
      variant: AgentVariantSchema.optional(),
    }),
    finalization: z
      .object({
        autoCommit: z.boolean().optional(),
        autoBranch: z.boolean().optional(),
        condenseOnComplete: z.boolean().optional(),
        gateThreshold: z.enum(['off', 'all', 'warning', 'critical']).optional(),
      })
      .optional(),
    repository: RepositoryInputSchema,
    ...StackedWorkspaceFields,
    profile: ProfileInputSchema,
    runtime: egressPolicySchema
      .safeExtend({
        sandboxAllocation: ManagedSandboxAllocationInput.optional(),
      })
      .strict()
      .optional(),
    options: z
      .object({
        kilocodeOrganizationId: canonicalOrganizationUuidSchema.optional(),
        createdOnPlatform: z.string().max(100).optional(),
      })
      .strict()
      .optional(),
  })
  .refine(requiresAppendSystemPromptGrouped, {
    message: 'appendSystemPrompt is required when mode is custom',
    path: ['agent', 'mode'],
  })
  .superRefine(validateModeAgainstInlineRuntimeAgentsGrouped)
  .superRefine((data, ctx) => {
    if (data.baseBranch !== undefined && data.repository.branch !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['baseBranch'],
        message: 'baseBranch cannot be combined with repository.branch',
      });
    }
    if (data.baseSha !== undefined && data.baseBranch === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['baseSha'],
        message: 'baseSha requires baseBranch',
      });
    }
    if (data.parentWorktreeId !== undefined && data.baseBranch === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['parentWorktreeId'],
        message: 'parentWorktreeId requires baseBranch',
      });
    }
  });

/** Output schema for the `start` endpoint. */
export const StartSessionOutput = z.object({
  cloudAgentSessionId: z.string(),
  kiloSessionId: z.string(),
  messageId: MessageIdSchema,
  delivery: z.enum(['sent', 'queued']),
  replayed: z.boolean().optional(),
  wrapperRunId: z.string().optional(),
});

/**
 * Input schema for the unified `send` endpoint.
 *
 * Sends a message to a session that was already created via `start`.
 * Repository auth is not accepted; existing session metadata and provider
 * integrations determine auth.
 */
export const SendMessageInput = z.object({
  cloudAgentSessionId: sessionIdSchema,
  message: z
    .object({
      prompt: z.string(),
      ...AttachmentFieldsSchema,
      id: MessageIdSchema.nullish(),
    })
    .superRefine((message, ctx) =>
      rejectEmptyPromptWithoutAttachments(
        { prompt: message.prompt, attachments: message.attachments },
        ctx
      )
    ),
  agent: z
    .object({
      mode: ModeSlugSchema,
      model: modelIdSchema,
      variant: AgentVariantSchema.optional(),
    })
    .optional(),
  finalization: z
    .object({
      autoCommit: z.boolean().optional(),
      condenseOnComplete: z.boolean().optional(),
    })
    .optional(),
});

/**
 * Input schema for updateSession endpoint.
 * Retained only for rewriting callbackTarget on session continuations.
 */
export const UpdateSessionInput = z
  .object({
    cloudAgentSessionId: sessionIdSchema.describe('Cloud-agent session ID to update'),

    callbackTarget: CallbackTargetSchema.nullable()
      .optional()
      .describe('Callback target (null to clear, value to set, undefined to skip)'),
  })
  .strict();

/** Output schema for updateSession endpoint */
export const UpdateSessionOutput = z.object({
  success: z.boolean().describe('Whether the update was successful'),
});

/**
 * Input schema for getSession endpoint.
 * Retrieves sanitized session metadata (no secrets).
 */
export const GetSessionInput = z.object({
  cloudAgentSessionId: sessionIdSchema.describe('Cloud-agent session ID to retrieve'),
});

export const GetEgressAuditInput = GetEgressAuditInputSchema.extend({
  cloudAgentSessionId: sessionIdSchema,
  organizationId: z
    .string()
    .min(1)
    .transform(canonicalOrganizationId)
    .optional()
    .describe('Organization pinned by a scoped Cloud Agent parent authority'),
  limit: z.number().int().min(1).max(100).default(50),
}).strict();

export const GetSandboxStatusInput = z
  .object({
    cloudAgentSessionId: SandboxStatusSessionIdSchema,
  })
  .strict();

export const WorktreeChangesInput = z.object({ cloudAgentSessionId: sessionIdSchema }).strict();
export const WorktreeFileInput = worktreeFileQuerySchema.extend({
  cloudAgentSessionId: sessionIdSchema,
});

export const SyncWorktreeBranchInput = z
  .object({
    cloudAgentSessionId: sessionIdSchema,
    organizationId: canonicalOrganizationIdSchema.optional(),
    baseBranch: branchNameSchema.optional(),
    upstreamSha: commitShaSchema.optional(),
  })
  .strict();

export const RestackWorktreeBranchInput = z
  .object({
    cloudAgentSessionId: sessionIdSchema,
    organizationId: canonicalOrganizationIdSchema.optional(),
    baseBranch: branchNameSchema.optional(),
    upstreamSha: commitShaSchema.optional(),
  })
  .strict();

export const AdoptWorktreeBaseInput = z
  .object({
    cloudAgentSessionId: sessionIdSchema,
    expectedWorktreeId: cloudAgentWorktreeIdSchema,
    baseBranch: branchNameSchema,
    baseSha: commitShaSchema,
  })
  .strict();

export const AdoptWorktreeBaseOutput = z.object({ success: z.literal(true) }).strict();

export {
  getWorktreeChangesOutputSchema as GetWorktreeChangesOutput,
  getWorktreeFileOutputSchema as GetWorktreeFileOutput,
  refreshWorktreeChangesOutputSchema as RefreshWorktreeChangesOutput,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
export { worktreeBranchOperationResultSchema as WorktreeBranchOperationOutput } from '../shared/worktree-git-operations.js';

/** Customer-safe, no-wake compute billing status for an existing session. */
export const GetComputeBillingStatusOutput = z.object({
  payer: z.object({ type: z.enum(['user', 'org']), id: z.string() }),
  attribution: z.enum(['payer_shared', 'session']),
  phase: z.enum(['idle', 'active', 'stopping', 'settling', 'unavailable']),
  estimatedHourlyRateMicrodollars: z.number().int().nonnegative().nullable(),
  estimatedIntervalAmountMicrodollars: z.number().int().nonnegative().nullable(),
  billingMode: z.enum(['shadow', 'paid']).nullable(),
  interval: z
    .object({
      id: z.string(),
      startedAt: z.string().datetime(),
      lastSeenAt: z.string().datetime(),
      stoppedAt: z.string().datetime().nullable(),
      confirmedSeconds: z.number().int().nonnegative(),
      settledBillableSeconds: z.number().int().nonnegative(),
    })
    .nullable(),
});

export const SandboxStatusSchema = z
  .enum(['healthy', 'destroyed', 'unreachable', 'unknown'])
  .describe('Sandbox reachability status for the session container');

export const SessionHealthExecutionSchema = z
  .enum(['healthy', 'unknown', 'stale', 'none'])
  .describe('Health status for active execution-compatible work, or none when no work is active');

export const ActiveExecutionStatusSchema = z
  .enum(['pending', 'running', 'completed', 'failed', 'interrupted'])
  .describe('Current status of active legacy execution or message-native work');

export const GetSessionHealthInput = z.object({
  cloudAgentSessionId: sessionIdSchema.describe('Cloud-agent session ID to inspect'),
});

export const GetSessionHealthOutput = z.object({
  cloudAgentSessionId: z.string().describe('Cloud-agent session ID'),
  sandboxId: z.string().optional().describe('Sandbox ID for the session'),
  sandboxStatus: SandboxStatusSchema,
  executionHealth: SessionHealthExecutionSchema,
  activeExecutionStatus: ActiveExecutionStatusSchema.optional(),
  activeExecutionId: z
    .string()
    .optional()
    .describe('Compatibility identity for active work: legacy executionId or current messageId'),
  /** The compute allocation this session's stored metadata pins, when it has one. */
  sandboxAllocation: sandboxAllocationSchema.optional(),
  /**
   * Code review only: whether the stored allocation is still offered to the
   * owner for review work. A code-review session that chose no allocation
   * reports `true`.
   */
  sandboxAllocationAuthorized: z.boolean().optional(),
});

export type GetSessionHealthResponse = z.infer<typeof GetSessionHealthOutput>;

/**
 * Compatibility activity object for getSession response.
 * Preserves its execution-shaped surface while projecting current message-native work.
 */
export const ExecutionStatusSchema = z
  .object({
    id: z.string().describe('Compatibility identity for current message-native work'),
    status: z
      .enum(['pending', 'running', 'completed', 'failed', 'interrupted'])
      .describe('Current message-native activity status'),
    startedAt: z.number().describe('Compatibility activity timestamp'),
    lastHeartbeat: z
      .number()
      .nullable()
      .describe('Last heartbeat timestamp from runner (null if never received)'),
    processId: z.string().nullable().describe('Sandbox process ID (null if not yet started)'),
    error: z.string().nullable().describe('Error message if execution failed (null if no error)'),
    health: z
      .enum(['healthy', 'stale', 'unknown'])
      .describe('Health status: healthy (<1min heartbeat), unknown (1-10min), stale (>10min)'),
  })
  .nullable()
  .describe('Current message-native activity projection (null if none)');

/**
 * Output schema for getSession endpoint.
 * Returns sanitized session metadata with lifecycle timestamps for idempotency.
 * Explicitly excludes secrets (tokens, env var values, setup commands, MCP configs).
 */
export const GetSessionOutput = z.object({
  sessionId: z.string().describe('Cloud-agent session ID'),
  kiloSessionId: z.string().optional().describe('Kilo CLI session ID'),
  title: z.string().nullable().optional(),
  associatedPr: z
    .object({
      url: z.string(),
      number: z.number(),
      state: z.string(),
      title: z.string().nullable(),
      headSha: z.string().nullable(),
      lastSyncedAt: z.string().datetime(),
      platform: z.string().optional(),
      reviewDecision: z.enum(['approved', 'changes_requested', 'review_required']).nullable(),
      reviewDecisionPending: z.boolean(),
    })
    .nullable()
    .optional(),
  totalCostMicrodollars: z.number().finite().nonnegative().nullable().optional(),
  createdOnPlatform: z.string().nullable().optional(),
  profileId: z.string().nullable().optional(),
  updateCursor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  userId: z.string().describe('Owner user ID'),
  orgId: z.string().optional().describe('Organization ID if applicable'),
  environmentId: z.string().uuid().optional().describe('Environment used to create the workspace'),
  sandboxId: z
    .string()
    .optional()
    .describe('Sandbox ID (hashed format like usr-abc123...) for correlating with Cloudflare logs'),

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

  prompt: z.string().optional().describe('Task prompt'),
  mode: z.string().optional().describe('Execution mode (built-in or custom slug)'),
  model: z.string().optional().describe('AI model'),
  variant: z.string().optional().describe('Thinking effort variant'),
  autoCommit: z.boolean().optional().describe('Auto-commit setting'),
  upstreamBranch: z.string().optional().describe('Upstream branch name'),
  branchName: z.string().optional().describe('Assigned workspace branch name'),

  runtimeAgents: z
    .array(
      z.object({
        slug: z.string(),
        name: z.string(),
        mode: z.enum(['primary', 'subagent', 'all']).optional(),
        hidden: z.boolean().optional(),
        disable: z.boolean().optional(),
        /** Optional model override so the chat UI can lock its model picker. */
        model: z.string().optional(),
        /** Optional thinking-effort variant override so the chat UI can lock its variant picker. */
        variant: z.string().optional(),
      })
    )
    .optional()
    .describe(
      'Custom agents installed on this session, including picker visibility and model overrides'
    ),

  execution: ExecutionStatusSchema,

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
      mode: z.enum(['unrestricted', 'allowlist']),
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

  // Callback configuration is intentionally NOT exposed here. The stored
  // `callbackTarget` may carry service-to-service auth headers (e.g. an
  // X-Internal-Secret used by downstream Worker callback ingresses), and
  // `getSession` is reachable by the session's owning user via the web tRPC
  // surface. Returning headers — even for "debug" — would leak that secret
  // to any user who can run a flow that creates a session on their behalf.
  // Use service-internal logs/storage if you need to inspect the target.

  initialMessageId: MessageIdSchema.optional(),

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

export type GetSessionResponse = z.infer<typeof GetSessionOutput>;

export const GetMessageResultInput = z
  .object({
    cloudAgentSessionId: sessionIdSchema.describe('Cloud-agent session ID to inspect'),
    messageId: MessageIdSchema.describe('Exact submitted message ID to inspect'),
    expectedWorktreeId: z
      .string()
      .min(1)
      .optional()
      .describe('Optional expected worktree identity for a scoped Cloud Agent parent'),
    organizationId: z
      .string()
      .min(1)
      .transform(canonicalOrganizationId)
      .optional()
      .describe('Organization pinned by a scoped Cloud Agent parent authority'),
  })
  .strict();

export const GetMessageResultOutput = z
  .object({
    cloudAgentSessionId: sessionIdSchema,
    messageId: MessageIdSchema,
    status: z.enum(['queued', 'running', 'completed', 'failed', 'interrupted']),
    createdAt: z.number(),
    queuedAt: z.number().optional(),
    acceptedAt: z.number().optional(),
    terminalAt: z.number().optional(),
    completionSource: SessionMessageCompletionSourceSchema.optional(),
    failure: SafeFailureProjectionSchema.extend({ retryable: z.boolean() }).optional(),
    gateResult: z.enum(['pass', 'fail']).optional(),
    branch: z.string().optional(),
    preparation: z
      .object({
        status: z.enum(['running', 'completed', 'failed']),
        failedStepLabel: z.string().optional(),
        reason: z.string().max(SAFE_FAILURE_MESSAGE_MAX_LENGTH).optional(),
      })
      .strict()
      .optional(),
    assistant: z
      .object({
        messageId: z.string(),
        text: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((result, ctx) => {
    const isFailedOrInterrupted = result.status === 'failed' || result.status === 'interrupted';
    const isTerminal = result.status === 'completed' || isFailedOrInterrupted;
    if (result.status === 'queued' && result.acceptedAt !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Queued results cannot include acceptedAt',
        path: ['acceptedAt'],
      });
    }
    if (!isTerminal && result.terminalAt !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Active results cannot include terminalAt',
        path: ['terminalAt'],
      });
    }
    if (!isTerminal && result.completionSource !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Active results cannot include completionSource',
        path: ['completionSource'],
      });
    }
    if (isFailedOrInterrupted) {
      if (result.failure?.stage === undefined || result.failure.code === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'Failed or interrupted results require failure stage and code',
          path: ['failure'],
        });
      }
    } else if (result.failure !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Only failed or interrupted results can include failure details',
        path: ['failure'],
      });
    }
    if (result.status !== 'completed' && result.gateResult !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Only completed results can include gateResult',
        path: ['gateResult'],
      });
    }
    if (result.status !== 'completed' && result.assistant !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Only completed results can include an assistant response',
        path: ['assistant'],
      });
    }
  });

export type GetMessageResultResponse = z.infer<typeof GetMessageResultOutput>;

/**
 * Compatibility response schema for public send/V2 endpoints.
 * `status: started` remains an external adapter projection; a queued response
 * acknowledges durable admission and does not claim wrapper execution started.
 */
export const ExecutionResponse = z.object({
  cloudAgentSessionId: z.string().describe('Cloud agent session ID'),
  status: z.literal('started').describe('Compatibility acknowledgment value'),
  streamUrl: z.string().describe('WebSocket URL for streaming output'),
  messageId: MessageIdSchema.describe('Durably admitted message ID'),
  delivery: z.enum(['sent', 'queued']).describe('Compatibility delivery state'),
  wrapperRunId: z
    .string()
    .optional()
    .describe('Wrapper run ID for correlating wrapper process lifetime'),
});
export type ExecutionResponse = z.infer<typeof ExecutionResponse>;

/**
 * Legacy V2 execution response.
 *
 * `executionId` is retained only as a backwards-compatible alias for
 * `messageId`; new callers should use `messageId`.
 */
export const LegacyExecutionResponse = ExecutionResponse.extend({
  executionId: z.string().describe('Deprecated compatibility alias for messageId'),
  discordRunStreamReference: z.uuid().optional(),
});
export type LegacyExecutionResponse = z.infer<typeof LegacyExecutionResponse>;

/**
 * @deprecated Use ExecutionResponse instead
 */
export const QueueAckResponse = ExecutionResponse;
export type QueueAckResponse = ExecutionResponse;

/**
 * Error response for 503 Service Unavailable when transient failures occur.
 * These are retryable errors - client should retry with backoff.
 */
export const TransientErrorResponse = z.object({
  error: z
    .enum([
      'SANDBOX_CONNECT_FAILED',
      'WORKSPACE_SETUP_FAILED',
      'KILO_SERVER_FAILED',
      'WRAPPER_START_FAILED',
    ])
    .describe('Error code indicating the type of transient failure'),
  message: z.string().describe('Human-readable error message'),
  retryable: z.literal(true).describe('Indicates this error is retryable'),
});
export type TransientErrorResponse = z.infer<typeof TransientErrorResponse>;
