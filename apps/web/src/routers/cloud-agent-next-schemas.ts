import { setupCommandsSchema } from '@kilocode/cloud-agent-profile/setup-script';
import * as z from 'zod';
import {
  permissionResponseSchema,
  pullRequestSummaryStateSchema,
  workspaceReviewDecisionSchema,
} from '@kilocode/app-shared/cloud-agent';
import { egressPolicySchema } from '@kilocode/worker-utils/egress-allowlist';
import { createEncryptedEnvelopeSchema } from '@kilocode/encryption/gcp-kms';
import { MAX_SESSION_ENV_VAR_VALUE_LENGTH } from '@kilocode/app-shared/agent-profile';
import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/cloud-agent-sdk/limits';
import {
  cloudAgentPromptSchema,
  githubRepoPathSchema,
  gitlabProjectPathSchema,
  ParentCallbackTargetSchema,
  requestedEnvironmentSchema,
} from '@kilocode/worker-utils/cloud-agent-authority';
import {
  CLOUD_AGENT_SAFE_FAILURE_MESSAGE_MAX_LENGTH,
  CloudAgentSafeFailureSchema,
} from '@kilocode/worker-utils/cloud-agent-failure';
import {
  cloudSessionMetadataSchema,
  cloudSessionMessagesPageInputSchema,
  cloudSessionMessagesPageWireSchema,
} from '@kilocode/cloud-agent-sdk/schemas';
import {
  cloudToolPartDetailInputSchema,
  cloudToolPartDetailWireSchema,
} from '@kilocode/cloud-agent-sdk/tool-part-detail';
import {
  SandboxLifecycleStatusSchema,
  SandboxProviderLabelSchema,
  SandboxStatusDetailCodeSchema,
  SandboxStatusSessionIdSchema,
} from '@cloud-agent-shared/sandbox-status';
import {
  getHostedWorkspaceChangeFileInput,
  getHostedWorkspaceChangeFileOutput as baseGetHostedWorkspaceChangeFileNextOutputSchema,
  getHostedWorkspaceChangesInput,
  getHostedWorkspaceChangesOutput as baseGetHostedWorkspaceChangesNextOutputSchema,
  getHostedWorkspacePullRequestFileInput,
  getHostedWorkspacePullRequestFileOutput as baseGetHostedWorkspacePullRequestFileNextOutputSchema,
  getHostedWorkspacePullRequestInput,
  getHostedWorkspacePullRequestOutput as baseGetHostedWorkspacePullRequestNextOutputSchema,
  refreshHostedWorkspaceChangesOutput as baseRefreshHostedWorkspaceChangesNextOutputSchema,
} from '@cloud-agent-shared/hosted-workspace-changes';
import { canonicalOrganizationUuidSchema } from '@cloud-agent-shared/organization-id';
import { SESSION_ID_RE } from '@cloud-agent-shared/protocol';
import {
  terminalPtyIdSchema,
  terminalSizeSchema,
  terminalPtyResultSchema,
  terminalCloseResultSchema,
  TERMINAL_SIZE_PAIR_ERROR_MESSAGE,
  hasCompleteTerminalSizePair,
} from '@cloud-agent-shared/sandbox-control-protocol';
export {
  terminalPtyIdSchema as cloudAgentTerminalPtyIdSchema,
  terminalSizeSchema as cloudAgentTerminalSizeSchema,
  terminalPtySchema as cloudAgentTerminalPtySchema,
} from '@cloud-agent-shared/sandbox-control-protocol';
import {
  RuntimeProfileLimits,
  RuntimeAgentSchema,
  RuntimeSkillsSchema,
} from '@cloud-agent-shared/runtime-profile';
import { PermissionConfigSchema } from '@kilocode/db/schema-types';
import {
  MAX_ENV_VARS,
  PREPARE_SESSION_ENCRYPTED_ENVELOPE_OPTIONS,
  mcpPlainSecretValueSchema,
  mcpServerConfigSchema,
  mcpServersRecordSchema,
} from '@cloud-agent-shared/prepare-session-limits';
import { GetEgressAuditInputSchema } from '@kilocode/worker-utils/egress-audit';
import { selectableSandboxAllocationInputSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  clientKiloSessionIdSchema,
  cloudAgentWorktreeIdSchema,
  hostedWorkspacePullRequestRefreshStatusSchema,
  MAX_GIT_URL_LENGTH,
  MESSAGE_ID_PATTERN,
  sessionIdSchema as kiloSessionIdSchema,
  validateCloudAgentRootSessionsCursor,
  validateCloudAgentWorkspacesCursor,
} from '@kilocode/session-ingest-contracts';
import { worktreeFileQuerySchema } from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import { worktreeBranchOperationResultSchema } from '@kilocode/worker-utils/cloud-agent-worktree-operations';
import { CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES } from '@/lib/cloud-agent/constants';
import {
  AttachmentsSchema,
  attachmentExtensionSchema,
  attachmentFilenameSchema,
  CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX,
  CLOUD_AGENT_ATTACHMENT_MAX_CONTENT_TYPE_LENGTH,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_RELAXED_CONTENT_TYPE_REGEX,
  isActiveAttachmentContentType,
} from '@kilocode/worker-utils/cloud-agent-attachments';
import { PREVIEW_PORT_MAX, PREVIEW_PORT_MIN } from '@cloud-agent-shared/preview-port';
import { previewTargetSchema, type PreviewTarget } from '@cloud-agent-shared/preview-target';
import { SessionMessageCompletionSourceSchema } from '@cloud-agent-shared/session-message-state';
import {
  CloudAgentExecutionStatusProjectionSchema,
  CloudAgentMessageResultBaseOutputSchema,
  CloudAgentSessionOutputSchema,
} from '@kilocode/session-ingest-contracts';

export {
  SandboxStatusSnapshotSchema as baseGetSandboxStatusNextOutputSchema,
  SANDBOX_STATUS_DETAIL_MESSAGES,
} from '@cloud-agent-shared/sandbox-status';
export { RuntimeSkillSchema as runtimeSkillInputSchema } from '@cloud-agent-shared/runtime-profile';
export {
  ListPreviewServicesOutputSchema as baseListPreviewServicesNextOutputSchema,
  type ListPreviewServicesOutput,
  type PreviewService,
} from '@cloud-agent-shared/preview-services';
export { GetEgressAuditResponseSchema as baseGetEgressAuditNextOutputSchema } from '@kilocode/worker-utils/egress-audit';
export type {
  SandboxLifecycleStatus,
  SandboxProviderLabel,
  SandboxStatusDetailCode,
  SandboxStatusSnapshot,
} from '@cloud-agent-shared/sandbox-status';

/**
 * Shared schemas for cloud-agent-next routers
 *
 * Uses V2 WebSocket-based API only.
 */

/**
 * Filename schema that combines the shared relaxed regex with the deny-list
 * check. Used by every layer that accepts an R2 object basename.
 */
export const cloudAgentRelaxedAttachmentFilenameSchema = attachmentFilenameSchema;

/**
 * Send-time attachment reference (`prepareSession`, `sendMessage`). Accepts
 * every basename the upload presign can issue, so a file uploaded with a
 * relaxed extension is not rejected when the message is sent.
 */
export const cloudAgentAttachmentsSchema = AttachmentsSchema;

/**
 * Upload-presign input. When `extension` is provided, the caller is opting
 * into the relaxed surface: `contentType` only needs to match the
 * `type/subtype` shape (≤128 chars) and the R2 key suffix is derived from the
 * validated extension, not from `contentType`. When `extension` is absent,
 * the legacy behavior is preserved: `contentType` must be one of the
 * existing allowed MIMEs and the suffix derives from the legacy MIME map.
 */
export const cloudAgentGetAttachmentUploadUrlSchema = z
  .object({
    messageUuid: z.uuid(),
    attachmentId: z.uuid(),
    contentType: z.string().min(1).max(CLOUD_AGENT_ATTACHMENT_MAX_CONTENT_TYPE_LENGTH),
    contentLength: z.number().int().positive().max(CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES),
    extension: attachmentExtensionSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.extension) {
      if (!CLOUD_AGENT_ATTACHMENT_RELAXED_CONTENT_TYPE_REGEX.test(data.contentType)) {
        ctx.addIssue({
          code: 'custom',
          path: ['contentType'],
          message: 'contentType must match type/subtype',
        });
      } else if (isActiveAttachmentContentType(data.contentType)) {
        ctx.addIssue({
          code: 'custom',
          path: ['contentType'],
          message: 'contentType must not be an active markup type',
        });
      }
    } else if (
      !(CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES as readonly string[]).includes(data.contentType)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['contentType'],
        message: `contentType must be one of: ${CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES.join(', ')}`,
      });
    }
  });

/**
 * Batch upload-presign input. Each item uses the same structural bounds as the
 * single-item presign, but content-type/extension policy is left to the
 * per-item helper so one invalid item cannot reject its siblings. The array is
 * bounded by the per-message attachment ceiling.
 */
export const cloudAgentGetAttachmentUploadUrlsSchema = z.object({
  items: z
    .array(
      z.object({
        messageUuid: z.uuid(),
        attachmentId: z.uuid(),
        contentType: z.string().min(1).max(CLOUD_AGENT_ATTACHMENT_MAX_CONTENT_TYPE_LENGTH),
        contentLength: z.number().int().positive().max(CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES),
        extension: z.string().regex(CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX).optional(),
      })
    )
    .min(1)
    .max(CLOUD_AGENT_ATTACHMENT_MAX_COUNT),
});

/**
 * Download-presign input. The presign helper re-validates the filename with
 * the same relaxed regex + deny-list combination so the key prefix can never
 * accept an unsafe basename. There is intentionally no org mirror — remote
 * CLI sessions are personal.
 */
export const cloudAgentGetAttachmentDownloadUrlSchema = z.object({
  messageUuid: z.uuid(),
  filename: cloudAgentRelaxedAttachmentFilenameSchema,
});

/**
 * Release-time input for the pending-upload ledger. A removed composer file
 * releases its admitted row so it stops consuming the per-message quota. The
 * keys are full R2 keys scoped to the caller; only 'pending' rows are released,
 * so a row already linked (or reaped) is never disturbed.
 */
export const cloudAgentReleasePendingUploadsSchema = z.object({
  objectKeys: z.array(z.string().min(1).max(1024)).min(1).max(CLOUD_AGENT_ATTACHMENT_MAX_COUNT),
});

export const messageIdNextSchema = z
  .string()
  .regex(MESSAGE_ID_PATTERN, 'Invalid message ID format');

/**
 * The shared runtime agent schema keeps `permission` flat and permissive so the
 * persisted `MetadataSchema` inference stays tractable. The web boundary
 * re-validates it with the authoritative `PermissionConfigSchema` so malformed
 * permission configs fail at the tRPC boundary instead of reaching session
 * preparation.
 */
export const runtimeAgentInputSchema = RuntimeAgentSchema.superRefine((agent, ctx) => {
  if (agent.config.permission === undefined) return;
  const parsed = PermissionConfigSchema.safeParse(agent.config.permission);
  if (parsed.success) return;
  for (const issue of parsed.error.issues) {
    ctx.addIssue({
      code: 'custom',
      path: ['config', 'permission', ...issue.path],
      message: issue.message,
    });
  }
});

const runtimeAgentsInputSchema = z
  .array(runtimeAgentInputSchema)
  .max(RuntimeProfileLimits.MAX_RUNTIME_AGENTS);

/**
 * Agent mode accepted by every cloud-agent-next call that names one: create,
 * update, and a follow-up send. A mode is a slug, and `custom` is one of them —
 * it selects the session's stored `appendSystemPrompt`, so a session created in
 * it stays usable afterwards. cloud-agent-next cross-validates a non-built-in
 * slug against the session's `runtimeAgents` list.
 */
export const agentSessionModeSchema = z
  .string()
  .min(1)
  .max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_SLUG_LENGTH)
  .regex(/^[a-z][a-z0-9-]*$/, 'Mode must be a slug');

/**
 * Thinking-effort variant for a model. Variants are model- and agent-specific
 * keys (the catalog's `opencode.variants`, or a stored profile agent's
 * `config.variant`), so only the stored length bound applies — the catalog
 * decides which keys exist, not this schema.
 */
export const agentVariantSchema = z.string().min(1).max(50);

const mcpSecretValueSchema = z.union([
  mcpPlainSecretValueSchema,
  createEncryptedEnvelopeSchema(PREPARE_SESSION_ENCRYPTED_ENVELOPE_OPTIONS),
]);

// Combined MCP server configuration schema — CLI-native local/remote format
export const mcpServerConfigNextSchema = mcpServerConfigSchema(mcpSecretValueSchema);

/**
 * Discriminated execution payload for follow-up messages and prepared-session
 * initialization. Mirrors the worker's SendMessageV2Payload schema; both
 * variants ride the same execution pipeline on the cloud-agent-next side.
 * Free-text fields are bounded by `CLOUD_AGENT_PROMPT_MAX_LENGTH` so both
 * entry paths enforce one limit: `arguments` expands into the prompt through
 * `$1`/`$ARGUMENTS`, and `command` stays a bare catalog name.
 */
export const sendMessageNextPayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('prompt'),
    prompt: z.string().min(1).max(CLOUD_AGENT_PROMPT_MAX_LENGTH),
    mode: agentSessionModeSchema,
    model: z.string().min(1),
    variant: agentVariantSchema.optional(),
  }),
  z.object({
    type: z.literal('command'),
    command: z.string().min(1),
    arguments: z.string().max(CLOUD_AGENT_PROMPT_MAX_LENGTH).default(''),
    mode: agentSessionModeSchema.optional(),
    model: z.string().min(1).optional(),
    variant: agentVariantSchema.optional(),
  }),
]);

/**
 * Send-only execution payload for follow-up messages. Mirrors
 * `sendMessageNextPayloadSchema` but allows an empty prompt, because a
 * follow-up send may carry attachments with no text; that is the
 * only difference, since both paths keep the shared length cap. Used only by
 * `baseSendMessageNextSchema.payload`; prepare `initialPayload` keeps the
 * `.min(1)` prompt via `sendMessageNextPayloadSchema`.
 */
export const sendMessageNextSendPayloadSchema = z.discriminatedUnion('type', [
  sendMessageNextPayloadSchema.options[0].extend({
    prompt: z.string().max(CLOUD_AGENT_PROMPT_MAX_LENGTH),
  }),
  sendMessageNextPayloadSchema.options[1],
]);

/**
 * Shared fields for prepareSession. Discriminated on `cloneFromKiloSessionId`:
 * the non-clone variant keeps the required `prompt` and the current optional
 * initial fields, while the clone-only variant requires the source session,
 * `autoInitiate: true`, and a stable `operationKey`, and forbids any synthetic
 * initial turn fields.
 */
const PrepareSessionSharedFields = {
  callbackTarget: ParentCallbackTargetSchema.optional(),
  // Repository source (mutually exclusive - must provide exactly one)
  githubRepo: githubRepoPathSchema.optional(),
  githubIntegrationId: z.uuid().optional(),
  gitlabProject: gitlabProjectPathSchema
    .optional()
    .describe('GitLab project path (e.g., group/project or group/subgroup/project)'),
  expectedGitLabInstanceUrl: z.url().max(2048).optional(),
  bitbucketRepo: z
    .object({
      fullName: githubRepoPathSchema,
      workspaceUuid: z.uuid(),
      repositoryUuid: z.uuid(),
    })
    .strict()
    .optional(),
  /**
   * Local-development only: clone a public repository by URL when no
   * source-control integration is configured. Mirrors the E2E harness's
   * `E2E_GIT_URL` path, which clones anonymously as `type: 'git'`. The
   * prepareSession handlers reject it outside development.
   */
  publicRepoUrl: z
    .string()
    .url('Enter a valid repository URL')
    .refine(value => /^https:\/\//i.test(value), 'Must be an https git URL')
    .optional(),

  // Execution params (required)
  mode: agentSessionModeSchema,
  model: z.string().min(1),
  variant: agentVariantSchema.optional(),

  /** The repository environment the user selected, with branches for its additional repositories. */
  requestedEnvironment: requestedEnvironmentSchema.optional(),
  /**
   * Set by a client that shows an environment picker. When several environments
   * contain the repository and none is selected, the start then fails and names
   * them; without it, the session runs with no environment.
   */
  requireEnvironmentChoice: z.literal(true).optional(),

  /**
   * Optional environment profile id. When omitted, the effective default
   * profile (personal default wins over org default) is used.
   */
  profileId: z.uuid().optional(),

  // Optional configuration
  envVars: z
    .record(z.string().max(256), z.string().max(MAX_SESSION_ENV_VAR_VALUE_LENGTH))
    .refine(envVars => Object.keys(envVars).length <= MAX_ENV_VARS, {
      message: `Maximum ${MAX_ENV_VARS} environment variables allowed`,
    })
    .optional(),
  setupCommands: setupCommandsSchema.optional(),
  mcpServers: mcpServersRecordSchema(mcpServerConfigNextSchema).optional(),
  runtimeSkills: RuntimeSkillsSchema.optional(),
  runtimeAgents: runtimeAgentsInputSchema.optional(),
  upstreamBranch: z.string().optional(),
  /** Start the new working branch from an existing pushed branch instead of the default. */
  baseBranch: z.string().min(1).max(256).optional(),
  /**
   * Create this workspace on top of another worktree. The server derives the
   * repository, platform, and integration from that parent; callers cannot
   * substitute a different repository or base.
   */
  stackOnWorktreeId: cloudAgentWorktreeIdSchema.optional(),
  autoCommit: z.boolean().optional(),
  autoBranch: z.boolean().optional(),
  attachments: cloudAgentAttachmentsSchema.optional(),
  devcontainer: z
    .boolean()
    .refine(value => !value, { message: 'Devcontainer support has been retired' })
    .optional(),
};

const PrepareSessionNonCloneVariant = z.object({
  prompt: cloudAgentPromptSchema,
  initialMessageId: messageIdNextSchema.optional(),
  initialPayload: sendMessageNextPayloadSchema.optional(),
  autoInitiate: z.boolean().optional(),
  /** Stable per-user-intent UUID; with `autoInitiate`, dedupes retries in the operation ledger. */
  operationKey: z.string().uuid().optional(),
  /** Client-proposed Kilo session ID, so the client can show the session before prepare returns. */
  kiloSessionId: clientKiloSessionIdSchema.optional(),
  /**
   * Optional source Kilo session to clone into this Cloud Agent session.
   * Old callers omit the field and create an empty destination session.
   */
  cloneFromKiloSessionId: z.undefined().optional(),
  cloneUpToMessageId: z.undefined().optional(),
  workspaceContinuation: z.undefined().optional(),
  ...PrepareSessionSharedFields,
});

const PrepareSessionCloneVariant = z.object({
  prompt: z.undefined().optional(),
  initialMessageId: z.undefined().optional(),
  initialPayload: z.undefined().optional(),
  cloneFromKiloSessionId: kiloSessionIdSchema,
  /**
   * Inclusive cut ("Fork from here"): copy only the source messages up to and
   * including this message. Omitted copies the whole session.
   */
  cloneUpToMessageId: messageIdNextSchema.optional(),
  workspaceContinuation: z.literal(true).optional(),
  autoInitiate: z.literal(true),
  operationKey: z.string().uuid(),
  ...PrepareSessionSharedFields,
});

// Schema for preparing a session
export const basePrepareSessionNextSchema = z
  .union([PrepareSessionNonCloneVariant, PrepareSessionCloneVariant])
  .and(egressPolicySchema)
  .refine(
    data => {
      const repositoryCount = [
        data.githubRepo,
        data.gitlabProject,
        data.bitbucketRepo,
        data.publicRepoUrl,
      ].filter(repository => repository !== undefined).length;
      return (
        repositoryCount === 1 || (repositoryCount === 0 && data.stackOnWorktreeId !== undefined)
      );
    },
    {
      message: 'Must provide exactly one repository source, or stack on an existing worktree',
      path: ['githubRepo'],
    }
  )
  .refine(
    data =>
      data.githubIntegrationId === undefined ||
      data.githubRepo !== undefined ||
      data.stackOnWorktreeId !== undefined,
    {
      message: 'GitHub integration requires a GitHub repository',
      path: ['githubIntegrationId'],
    }
  )
  .refine(
    data =>
      !data.expectedGitLabInstanceUrl ||
      (data.cloneFromKiloSessionId && data.gitlabProject && !data.stackOnWorktreeId),
    {
      message: 'A GitLab instance check requires a GitLab clone request',
      path: ['expectedGitLabInstanceUrl'],
    }
  )
  .refine(
    data => !data.workspaceContinuation || (!data.stackOnWorktreeId && !data.cloneUpToMessageId),
    {
      message: 'Workspace continuation requires a full clone into a new workspace',
      path: ['workspaceContinuation'],
    }
  )
  .refine(data => data.baseBranch === undefined || data.upstreamBranch === undefined, {
    message: 'Choose either a base branch or an upstream branch, not both',
    path: ['baseBranch'],
  })
  .refine(data => data.stackOnWorktreeId === undefined || data.upstreamBranch === undefined, {
    message: 'A stacked workspace cannot use an upstream branch',
    path: ['upstreamBranch'],
  })
  .refine(
    data => data.initialPayload?.type !== 'prompt' || data.initialPayload.prompt.trim().length > 0,
    {
      message: 'Prompt is required',
      path: ['initialPayload', 'prompt'],
    }
  );

export const personalPrepareSessionNextSchema = basePrepareSessionNextSchema
  .and(
    z.object({
      sandboxAllocation: selectableSandboxAllocationInputSchema.optional(),
    })
  )
  .refine(data => data.bitbucketRepo === undefined, {
    message: 'Bitbucket repositories require an organization',
    path: ['bitbucketRepo'],
  })
  .refine(data => !data.devcontainer || data.sandboxAllocation === undefined, {
    message: 'Sandbox selection is not available with dev containers. Choose Default.',
    path: ['sandboxAllocation'],
  });

export const organizationPrepareSessionNextSchema = basePrepareSessionNextSchema
  .and(
    z.object({
      organizationId: z.uuid().toLowerCase(),
      sandboxAllocation: selectableSandboxAllocationInputSchema.optional(),
    })
  )
  .refine(data => !data.devcontainer || data.sandboxAllocation === undefined, {
    message: 'Sandbox selection is not available with dev containers. Choose Default.',
    path: ['sandboxAllocation'],
  });

// Output schema for prepareSession
export const basePrepareSessionNextOutputSchema = z.object({
  kiloSessionId: kiloSessionIdSchema,
  cloudAgentSessionId: z.string(),
  worktreeId: cloudAgentWorktreeIdSchema.optional(),
  /** `true` when the response replays an already-settled create for the same `operationKey`. */
  replayed: z.boolean().optional(),
});

export const baseGetStackedWorkspaceSourceNextSchema = z
  .object({
    worktreeId: cloudAgentWorktreeIdSchema,
  })
  .strict();

export const organizationGetStackedWorkspaceSourceNextSchema =
  baseGetStackedWorkspaceSourceNextSchema.extend({
    organizationId: z.uuid(),
  });

export const stackedWorkspaceProviderInputNextSchema = z
  .object({
    githubRepo: z.string().optional(),
    githubIntegrationId: z.uuid().nullable().optional(),
    gitlabProject: z.string().optional(),
    bitbucketRepo: z
      .object({
        fullName: z.string(),
        workspaceUuid: z.uuid(),
        repositoryUuid: z.uuid(),
      })
      .strict()
      .optional(),
    publicRepoUrl: z.string().optional(),
  })
  .strict();

export const baseStackedWorkspaceSourceNextOutputSchema = z
  .object({
    worktreeId: z.string(),
    repository: z.string(),
    gitUrl: z.string(),
    platform: z.enum(['github', 'gitlab', 'bitbucket', 'git']),
    branch: z.string(),
    prNumber: z.number().int().nullable(),
    basePushed: z.boolean(),
    githubIntegrationId: z.uuid().nullable(),
    providerInput: stackedWorkspaceProviderInputNextSchema,
  })
  .strict();

/**
 * Control-plane `workspace_<uuid>` session id. The accepted shape is the
 * worker/wrapper `SESSION_ID_RE`, so the accepted set changes in one place. A
 * boundary that has its own wording passes `message`; the default keeps the
 * validation message out of the user's way instead of echoing the pattern.
 */
function controlPlaneSessionIdSchema(message = 'Invalid session ID format') {
  return z.string().regex(SESSION_ID_RE, message);
}

/**
 * Sync and Restack are session-only: the caller names the session and the
 * server derives the branch, base, and upstream. No client-supplied SHA or
 * branch target is accepted.
 */
export const baseSyncWorktreeBranchNextSchema = z
  .object({
    cloudAgentSessionId: controlPlaneSessionIdSchema(),
  })
  .strict();

export const baseRestackWorktreeBranchNextSchema = z
  .object({
    cloudAgentSessionId: controlPlaneSessionIdSchema(),
  })
  .strict();

export const baseSyncWorktreeBranchNextOutputSchema = worktreeBranchOperationResultSchema;
export const baseRestackWorktreeBranchNextOutputSchema = worktreeBranchOperationResultSchema;

export const baseCreateWorktreeChatNextSchema = z
  .object({
    sourceKiloSessionId: kiloSessionIdSchema.optional(),
    cloudAgentSessionId: controlPlaneSessionIdSchema().optional(),
    operationKey: z.uuid(),
    /** Client-proposed id for the new chat, so the client can show it before this returns. */
    kiloSessionId: clientKiloSessionIdSchema.optional(),
  })
  .strict()
  .refine(
    input => input.sourceKiloSessionId !== undefined || input.cloudAgentSessionId !== undefined,
    'A source session is required'
  );

export const baseCreateWorktreeChatNextOutputSchema = z
  .object({
    kiloSessionId: kiloSessionIdSchema,
    cloudAgentSessionId: controlPlaneSessionIdSchema(),
    worktreeId: cloudAgentWorktreeIdSchema,
    replayed: z.boolean().optional(),
  })
  .strict();

// Schema for initiating from a prepared session
export const baseInitiateFromPreparedSessionNextSchema = z
  .object({
    cloudAgentSessionId: z.string(),
  })
  .strict();

const controlPlaneSessionIdNextSchema = controlPlaneSessionIdSchema(
  'Worktree review requires a control-plane session'
);

// Schema for sending a message (V2 - uses cloudAgentSessionId)
export const baseSendMessageNextSchema = z
  .object({
    cloudAgentSessionId: z.string(),
    payload: sendMessageNextSendPayloadSchema,
    expectedWorktreeId: cloudAgentWorktreeIdSchema.optional(),
    autoCommit: z.boolean().optional(),
    /**
     * Durable user-message identity. The control plane replays a repeated id
     * instead of admitting a second turn, so a client retry after a failed
     * response must carry the id of the turn it is retrying; the server cannot
     * invent one on the client's behalf.
     */
    messageId: messageIdNextSchema,
    attachments: cloudAgentAttachmentsSchema.optional(),
  })
  .refine(
    data =>
      data.expectedWorktreeId === undefined ||
      controlPlaneSessionIdNextSchema.safeParse(data.cloudAgentSessionId).success,
    { message: 'Worktree review requires a control-plane session', path: ['cloudAgentSessionId'] }
  )
  .refine(
    data => {
      if (data.payload.type === 'command') return true;
      if (data.payload.prompt.trim().length > 0) return true;
      return (data.attachments?.files.length ?? 0) > 0;
    },
    {
      message: 'Prompt is required',
      path: ['payload', 'prompt'],
    }
  );

export const baseGetMessageResultNextSchema = z.object({
  cloudAgentSessionId: controlPlaneSessionIdNextSchema,
  expectedWorktreeId: cloudAgentWorktreeIdSchema
    .optional()
    .describe(
      'Required for ordinary user calls; optional only for delegated Cloud Agent authority.'
    ),
  messageId: messageIdNextSchema,
});

// Mirrors the Worker's public result contract without duplicating its strict
// validation. Non-strict here keeps a rolling deploy's reads forward
// compatible; the Worker remains the authority for the full shape.
export const baseGetMessageResultNextOutputSchema = CloudAgentMessageResultBaseOutputSchema.extend({
  cloudAgentSessionId: controlPlaneSessionIdNextSchema,
  messageId: messageIdNextSchema,
  completionSource: SessionMessageCompletionSourceSchema.optional(),
  failure: CloudAgentSafeFailureSchema.extend({ retryable: z.boolean() }).optional(),
  preparation: z
    .object({
      status: z.enum(['running', 'completed', 'failed']),
      failedStepLabel: z.string().optional(),
      reason: z.string().max(CLOUD_AGENT_SAFE_FAILURE_MESSAGE_MAX_LENGTH).optional(),
    })
    .optional(),
});

export const baseListChildSessionsNextSchema = z
  .object({
    limit: z.number().int().min(1).max(50).default(20),
    cursor: z.uuid().optional(),
  })
  .strict();

export const baseListChildSessionsNextOutputSchema = z
  .object({
    sessions: z.array(
      z
        .object({
          cloudAgentSessionId: controlPlaneSessionIdNextSchema,
          initialMessageId: messageIdNextSchema.optional(),
          worktreeId: cloudAgentWorktreeIdSchema.optional(),
        })
        .strict()
    ),
    nextCursor: z.uuid().optional(),
  })
  .strict();

// Schema for interrupting a session
export const baseInterruptSessionNextSchema = z.object({
  sessionId: z.string(),
});

// Schema for canceling one queued (not yet accepted) message by id.
export const baseCancelQueuedMessageNextSchema = z.object({
  sessionId: z.string(),
  messageId: messageIdNextSchema,
});

// Schema for getting session state
export const baseGetSessionNextSchema = z.object({
  cloudAgentSessionId: z.string(),
});

export const baseGetEgressAuditNextSchema = GetEgressAuditInputSchema.extend({
  cloudAgentSessionId: controlPlaneSessionIdSchema(),
  limit: z.number().int().min(1).max(100).default(50),
}).strict();
export const baseGetSessionMessagesPageNextSchema = cloudSessionMessagesPageInputSchema;
export const baseGetSessionMessagesPageNextOutputSchema = cloudSessionMessagesPageWireSchema;
export const baseGetSessionToolPartDetailNextSchema = cloudToolPartDetailInputSchema;
export const baseGetSessionToolPartDetailNextOutputSchema = cloudToolPartDetailWireSchema;

export const baseGetSandboxStatusNextSchema = z
  .object({
    cloudAgentSessionId: SandboxStatusSessionIdSchema,
  })
  .strict();

export const baseGetPendingInteractionsNextSchema = z.object({
  cloudAgentSessionId: z.string(),
});

export const baseGetPendingInteractionsNextOutputSchema = z.object({
  questions: z.array(z.unknown()),
  permissions: z.array(z.unknown()),
});

export const baseWorktreeChangesNextSchema = z
  .object({
    cloudAgentSessionId: controlPlaneSessionIdSchema('Changes require a control-plane session'),
  })
  .strict();

export const baseWorktreeFileNextSchema = worktreeFileQuerySchema.extend(
  baseWorktreeChangesNextSchema.shape
);

export const baseCreateTerminalNextSchema = z
  .object({
    cloudAgentSessionId: z.string(),
    /**
     * `false` creates the PTY without a connection ticket: a bearer caller (the mobile app) mints
     * its terminal ticket at UTS `POST /tickets` from its own grant. Absent or `true`, the browser
     * session mints the ticket here.
     */
    mintTicket: z.boolean().optional(),
  })
  .extend(terminalSizeSchema.partial().shape)
  .refine(hasCompleteTerminalSizePair, {
    message: TERMINAL_SIZE_PAIR_ERROR_MESSAGE,
  });

export const baseResizeTerminalNextSchema = z
  .object({
    cloudAgentSessionId: z.string(),
    ptyId: terminalPtyIdSchema,
  })
  .extend(terminalSizeSchema.shape);

export const baseCloseTerminalNextSchema = z.object({
  cloudAgentSessionId: z.string(),
  ptyId: terminalPtyIdSchema,
});

/** The ticket fields are absent exactly when the input asked for no ticket (`mintTicket: false`). */
export const baseCreateTerminalNextOutputSchema = terminalPtyResultSchema.extend({
  ptyId: terminalPtyIdSchema,
  wsUrl: z.string().min(1).optional(),
  ticket: z.string().min(1).optional(),
  expiresAt: z.number().int().positive().optional(),
});

export const baseRefreshTerminalTicketNextSchema = z.object({
  cloudAgentSessionId: z.string(),
  ptyId: terminalPtyIdSchema,
});

export const baseRefreshTerminalTicketNextOutputSchema = z.object({
  wsUrl: z.string().min(1),
  ticket: z.string().min(1),
  expiresAt: z.number().int().positive(),
});

export const baseResizeTerminalNextOutputSchema = terminalPtyResultSchema;

export const baseCloseTerminalNextOutputSchema = terminalCloseResultSchema;

export const baseListPreviewServicesNextSchema = previewTargetSchema;

const previewRequestSchema = z.object({
  port: z.number().int().min(PREVIEW_PORT_MIN).max(PREVIEW_PORT_MAX),
  /** Where the preview opens; the Worker validates it where it redirects. */
  path: z.string().startsWith('/').max(2048).optional(),
});

export const baseCreatePreviewNextSchema = z.intersection(
  previewTargetSchema,
  previewRequestSchema
);

export const baseCreatePreviewNextOutputSchema = z.object({
  url: z.url(),
  expiresAt: z.number().int().positive(),
});

export const basePreviewOptionsNextSchema = z.intersection(
  previewTargetSchema,
  z.object({
    organizationId: z.uuid().optional(),
  })
);

/**
 * The target from a parsed preview input. The shared schema guarantees exactly
 * one field; this narrows the union for the ownership check and ticket payload.
 */
export function previewTargetFromInput(input: {
  worktreeId?: string;
  cloudAgentSessionId?: string;
}): PreviewTarget | null {
  if (input.worktreeId !== undefined) return { worktreeId: input.worktreeId };
  if (input.cloudAgentSessionId !== undefined) {
    return { cloudAgentSessionId: input.cloudAgentSessionId };
  }
  return null;
}

/** The Worker's answer: its preview hostname with a `{port}` placeholder. */
export const workerPreviewOptionsSchema = z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(false) }),
  z.object({ enabled: z.literal(true), hostTemplate: z.string().min(1) }),
]);

/** The browser's answer: the full preview URL with a `{port}` placeholder. */
export const basePreviewOptionsNextOutputSchema = z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(false) }),
  z.object({ enabled: z.literal(true), urlTemplate: z.string().min(1) }),
]);

// Execution status schema for getSession response
export const executionStatusNextSchema = CloudAgentExecutionStatusProjectionSchema;

// Output schema for getSession (sanitized, no secrets)
export const baseGetSessionNextOutputSchema = CloudAgentSessionOutputSchema.extend({
  kiloSessionId: kiloSessionIdSchema.optional(),
  title: cloudSessionMetadataSchema.shape.title,
  associatedPr: cloudSessionMetadataSchema.shape.associatedPr,
  totalCostMicrodollars: cloudSessionMetadataSchema.shape.totalCostMicrodollars,
  createdOnPlatform: cloudSessionMetadataSchema.shape.createdOnPlatform,
  profileId: cloudSessionMetadataSchema.shape.profileId,

  // Initial message ID for correlation
  initialMessageId: messageIdNextSchema.optional(),

  // `updateCursor` from the Worker's event log is deliberately NOT projected:
  // no web consumer reads it, and it is an internal log offset.
});

// Schema for answering a question
export const baseAnswerQuestionNextSchema = z.object({
  sessionId: z.string(),
  questionId: z.string().min(1),
  answers: z.array(z.array(z.string())),
});

// Schema for rejecting a question
export const baseRejectQuestionNextSchema = z.object({
  sessionId: z.string(),
  questionId: z.string().min(1),
});

// Schema for answering a permission request
export const baseAnswerPermissionNextSchema = z.object({
  sessionId: z.string(),
  permissionId: z.string().min(1),
  response: permissionResponseSchema,
});

// Output schema for V2 initiation/message procedures
export const baseInitiateSessionNextOutputSchema = z.object({
  cloudAgentSessionId: z.string(),
  executionId: z.string().optional(),
  status: z.literal('started'),
  streamUrl: z.string().min(1), // Can be relative path or full URL
  messageId: messageIdNextSchema,
  delivery: z.enum(['sent', 'queued']),
});

// ── Hosted workspace and turn procedures ────────────────────────────────────

export {
  baseGetHostedWorkspaceChangesNextOutputSchema,
  baseRefreshHostedWorkspaceChangesNextOutputSchema,
  baseGetHostedWorkspaceChangeFileNextOutputSchema,
  baseGetHostedWorkspacePullRequestNextOutputSchema,
  baseGetHostedWorkspacePullRequestFileNextOutputSchema,
};

const hostedWorkspaceOrganizationField = {
  organizationId: canonicalOrganizationUuidSchema,
};

const hostedWorkspaceGitHubRepositorySchema = githubRepoPathSchema;

const hostedWorkspacePullRequestCountSchema = z.number().int().nonnegative();

export const hostedSessionSummarySchema = z
  .object({
    kiloSessionId: kiloSessionIdSchema,
    cloudAgentSessionId: z.string().min(1),
    workspaceId: cloudAgentWorktreeIdSchema.nullable(),
    userId: z.string().min(1),
    organizationId: z.string().nullable(),
    title: z.string().max(512).nullable(),
    gitUrl: z.string().max(MAX_GIT_URL_LENGTH).nullable(),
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

const workspacePullRequestChecksSchema = z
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

const workspacePullRequestSummarySchema = z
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

export const hostedWorkspaceSummarySchema = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    userId: z.string().min(1),
    organizationId: z.string().nullable(),
    name: z.string().nullable(),
    repositoryProvider: z.enum(['github', 'gitlab', 'bitbucket', 'git']).nullable(),
    gitUrl: z.string().max(MAX_GIT_URL_LENGTH).nullable(),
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

export const baseListHostedWorkspacesNextSchema = z
  .object({
    limit: z.number().int().min(1).max(50).default(50),
    sessionLimit: z.number().int().min(1).max(100).default(10),
    cursor: z
      .string()
      .min(1)
      .max(256)
      .refine(validateCloudAgentWorkspacesCursor, 'Invalid hosted workspaces cursor')
      .optional(),
    repositoryUrl: z.string().min(1).max(MAX_GIT_URL_LENGTH).optional(),
  })
  .strict();

export const organizationListHostedWorkspacesNextSchema = baseListHostedWorkspacesNextSchema
  .extend(hostedWorkspaceOrganizationField)
  .strict();

export const baseListHostedWorkspacesNextOutputSchema = z
  .object({
    items: z.array(hostedWorkspaceSummarySchema),
    nextCursor: z.string().min(1).max(256).refine(validateCloudAgentWorkspacesCursor).nullable(),
  })
  .strict();

export const baseGetHostedWorkspaceNextSchema = z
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

export const organizationGetHostedWorkspaceNextSchema = baseGetHostedWorkspaceNextSchema
  .extend(hostedWorkspaceOrganizationField)
  .strict();

export const baseGetHostedWorkspaceNextOutputSchema = hostedWorkspaceSummarySchema.nullable();

const hostedWorkspaceBillingSubjectSchema = z
  .object({ type: z.enum(['user', 'org']), id: z.string().min(1).max(256) })
  .strict();

const hostedWorkspaceBillingActorSchema = z
  .object({ type: z.enum(['user', 'bot']), id: z.string().min(1).max(256) })
  .strict();

export const baseGetHostedWorkspaceStatusNextSchema = z
  .object({ workspaceId: cloudAgentWorktreeIdSchema })
  .strict();

export const organizationGetHostedWorkspaceStatusNextSchema = baseGetHostedWorkspaceStatusNextSchema
  .extend(hostedWorkspaceOrganizationField)
  .strict();

export const baseGetHostedWorkspaceStatusNextOutputSchema = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    userId: z.string().min(1),
    organizationId: z.string().nullable(),
    deletionState: z.enum(['active', 'deleting', 'deleted']),
    observedAt: z.number().int().nonnegative(),
    compute: z
      .object({
        status: SandboxLifecycleStatusSchema,
        detailCode: SandboxStatusDetailCodeSchema,
        provider: SandboxProviderLabelSchema,
        observedAt: z.number().int().nonnegative(),
        estimatedSleepAt: z.number().int().nonnegative().nullable(),
      })
      .strict(),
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
        payer: hostedWorkspaceBillingSubjectSchema.nullable(),
        actor: hostedWorkspaceBillingActorSchema.nullable(),
        onBehalfOf: hostedWorkspaceBillingSubjectSchema.nullable(),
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

export const baseGetHostedWorkspaceChangesNextSchema = getHostedWorkspaceChangesInput
  .omit({ kilocodeOrganizationId: true })
  .strict();

export const organizationGetHostedWorkspaceChangesNextSchema =
  baseGetHostedWorkspaceChangesNextSchema.extend(hostedWorkspaceOrganizationField).strict();

export const baseRefreshHostedWorkspaceChangesNextSchema = baseGetHostedWorkspaceChangesNextSchema;

export const organizationRefreshHostedWorkspaceChangesNextSchema =
  organizationGetHostedWorkspaceChangesNextSchema;

export const baseGetHostedWorkspaceChangeFileNextSchema = getHostedWorkspaceChangeFileInput
  .omit({ kilocodeOrganizationId: true })
  .strict();

export const organizationGetHostedWorkspaceChangeFileNextSchema =
  baseGetHostedWorkspaceChangeFileNextSchema.extend(hostedWorkspaceOrganizationField).strict();

export const baseGetHostedWorkspacePullRequestNextSchema = getHostedWorkspacePullRequestInput
  .omit({ kilocodeOrganizationId: true })
  .strict();

export const organizationGetHostedWorkspacePullRequestNextSchema =
  baseGetHostedWorkspacePullRequestNextSchema.extend(hostedWorkspaceOrganizationField).strict();

export const baseRefreshHostedWorkspacePullRequestNextSchema = z
  .object({ workspaceId: cloudAgentWorktreeIdSchema })
  .strict();

export const organizationRefreshHostedWorkspacePullRequestNextSchema =
  baseRefreshHostedWorkspacePullRequestNextSchema.extend(hostedWorkspaceOrganizationField).strict();

export const baseRefreshHostedWorkspacePullRequestNextOutputSchema = z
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

export const baseGetHostedWorkspacePullRequestFileNextSchema =
  getHostedWorkspacePullRequestFileInput.omit({ kilocodeOrganizationId: true }).strict();

export const organizationGetHostedWorkspacePullRequestFileNextSchema =
  baseGetHostedWorkspacePullRequestFileNextSchema.extend(hostedWorkspaceOrganizationField).strict();

export const baseListHostedSessionsNextSchema = z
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

export const organizationListHostedSessionsNextSchema = baseListHostedSessionsNextSchema
  .extend(hostedWorkspaceOrganizationField)
  .strict();

export const baseListHostedSessionsNextOutputSchema = z
  .object({
    items: z.array(hostedSessionSummarySchema),
    nextCursor: z.string().min(1).max(256).refine(validateCloudAgentRootSessionsCursor).nullable(),
  })
  .strict();

export const baseGetHostedTurnResultNextSchema = z
  .object({
    sessionId: z.union([kiloSessionIdSchema, controlPlaneSessionIdSchema()]),
    messageId: messageIdNextSchema.optional(),
  })
  .strict();

export const baseGetHostedTurnResultNextOutputSchema = z
  .object({
    cloudAgentSessionId: controlPlaneSessionIdNextSchema,
    turn: baseGetMessageResultNextOutputSchema.nullable(),
  })
  .strict();

export const baseListHostedWorkspaceRepositoriesNextSchema = z
  .object({
    organizationId: canonicalOrganizationUuidSchema,
    integrationId: z.uuid(),
    primaryRepo: hostedWorkspaceGitHubRepositorySchema,
    page: z.int().min(1).max(100).optional(),
  })
  .strict();

export const baseListHostedWorkspaceRepositoriesNextOutputSchema = z
  .object({
    hostedAdditionalRepositoriesVersion: z.literal(1),
    repositories: z
      .array(
        z
          .object({
            id: z.int().positive(),
            fullName: hostedWorkspaceGitHubRepositorySchema,
            private: z.boolean(),
          })
          .strict()
      )
      .max(100),
    nextPage: z.int().min(1).max(100).optional(),
  })
  .strict();

export type ListHostedWorkspacesInput = z.input<typeof baseListHostedWorkspacesNextSchema>;
export type ListHostedWorkspacesOutput = z.infer<typeof baseListHostedWorkspacesNextOutputSchema>;
export type ListHostedWorkspaceRepositoriesInput = z.input<
  typeof baseListHostedWorkspaceRepositoriesNextSchema
>;
export type ListHostedWorkspaceRepositoriesOutput = z.infer<
  typeof baseListHostedWorkspaceRepositoriesNextOutputSchema
>;
export type GetHostedWorkspaceInput = z.input<typeof baseGetHostedWorkspaceNextSchema>;
export type GetHostedWorkspaceOutput = z.infer<typeof baseGetHostedWorkspaceNextOutputSchema>;
export type GetHostedWorkspaceStatusInput = z.input<
  typeof baseGetHostedWorkspaceStatusNextSchema
> & { kilocodeOrganizationId?: string };
export type GetHostedWorkspaceStatusOutput = z.infer<
  typeof baseGetHostedWorkspaceStatusNextOutputSchema
>;
export type GetHostedWorkspaceChangesInput = z.input<typeof getHostedWorkspaceChangesInput>;
export type GetHostedWorkspaceChangesOutput = z.infer<
  typeof baseGetHostedWorkspaceChangesNextOutputSchema
>;
export type RefreshHostedWorkspaceChangesInput = GetHostedWorkspaceChangesInput;
export type RefreshHostedWorkspaceChangesOutput = z.infer<
  typeof baseRefreshHostedWorkspaceChangesNextOutputSchema
>;
export type GetHostedWorkspaceChangeFileInput = z.input<typeof getHostedWorkspaceChangeFileInput>;
export type GetHostedWorkspaceChangeFileOutput = z.infer<
  typeof baseGetHostedWorkspaceChangeFileNextOutputSchema
>;
export type GetHostedWorkspacePullRequestInput = z.input<typeof getHostedWorkspacePullRequestInput>;
export type GetHostedWorkspacePullRequestOutput = z.infer<
  typeof baseGetHostedWorkspacePullRequestNextOutputSchema
>;
export type RefreshHostedWorkspacePullRequestInput = z.input<
  typeof baseRefreshHostedWorkspacePullRequestNextSchema
>;
export type RefreshHostedWorkspacePullRequestOutput = z.infer<
  typeof baseRefreshHostedWorkspacePullRequestNextOutputSchema
>;
export type GetHostedWorkspacePullRequestFileInput = z.input<
  typeof getHostedWorkspacePullRequestFileInput
>;
export type GetHostedWorkspacePullRequestFileOutput = z.infer<
  typeof baseGetHostedWorkspacePullRequestFileNextOutputSchema
>;
export type ListHostedSessionsInput = z.input<typeof baseListHostedSessionsNextSchema>;
export type ListHostedSessionsOutput = z.infer<typeof baseListHostedSessionsNextOutputSchema>;
export type GetHostedTurnResultInput = z.input<typeof baseGetHostedTurnResultNextSchema>;
export type GetHostedTurnResultOutput = z.infer<typeof baseGetHostedTurnResultNextOutputSchema>;
