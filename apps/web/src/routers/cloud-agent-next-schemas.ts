import { setupCommandsSchema } from '@kilocode/cloud-agent-profile/setup-script';
import {
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_SLUG_LENGTH,
  MAX_PROFILE_AGENTS,
  MAX_PROFILE_SKILLS,
  MAX_SESSION_ENV_VAR_KEY_LENGTH,
  MAX_SESSION_ENV_VAR_VALUE_LENGTH,
  MAX_SKILL_MARKDOWN_LENGTH,
  MAX_SKILL_NAME_LENGTH,
} from '@kilocode/app-shared/agent-profile';
import * as z from 'zod';
import { egressPolicySchema } from '@kilocode/worker-utils/egress-allowlist';
import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/cloud-agent-sdk/limits';
import {
  cloudAgentPromptSchema,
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
import { SandboxStatusSessionIdSchema } from '@cloud-agent-shared/sandbox-status';
import { SESSION_ID_RE } from '@cloud-agent-shared/protocol';
import {
  MAX_ENCRYPTED_DATA_LENGTH,
  MAX_ENCRYPTED_DEK_LENGTH,
  MAX_ENV_VARS,
  MAX_RUNTIME_SKILL_COMPANION_FILES,
  MAX_RUNTIME_SKILL_COMPANION_FILES_TOTAL,
  mcpCommandSchema,
  mcpEnvOrHeadersRecordSchema,
  mcpRemoteUrlSchema,
  mcpServersRecordSchema,
} from '@cloud-agent-shared/prepare-session-limits';
import { GetEgressAuditInputSchema } from '@kilocode/worker-utils/egress-audit';
import { selectableSandboxAllocationInputSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  clientKiloSessionIdSchema,
  cloudAgentWorktreeIdSchema,
  MESSAGE_ID_PATTERN,
  sessionIdSchema as kiloSessionIdSchema,
} from '@kilocode/session-ingest-contracts';
import { worktreeFileQuerySchema } from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import { worktreeBranchOperationResultSchema } from '@kilocode/worker-utils/cloud-agent-worktree-operations';
import {
  CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES,
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX,
  CLOUD_AGENT_ATTACHMENT_MAX_CONTENT_TYPE_LENGTH,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
  CLOUD_AGENT_ATTACHMENT_RELAXED_CONTENT_TYPE_REGEX,
  CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX,
} from '@/lib/cloud-agent/constants';
import { PREVIEW_PORT_MAX, PREVIEW_PORT_MIN } from '@cloud-agent-shared/preview-port';
import { previewTargetSchema, type PreviewTarget } from '@cloud-agent-shared/preview-target';

export {
  SandboxStatusSnapshotSchema as baseGetSandboxStatusNextOutputSchema,
  SANDBOX_STATUS_DETAIL_MESSAGES,
} from '@cloud-agent-shared/sandbox-status';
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

const DENIED_EXTENSION_SET = new Set<string>(CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS);

/**
 * Shared relaxed-filename regex for the post-S2 world: a UUID with any
 * `^[a-z0-9]{1,16}$` suffix. The deny-list is enforced separately by
 * `cloudAgentRelaxedAttachmentFilenameSchema` so callers that need a
 * deny-list-validated basename (download presign, attachment list) can use
 * the same regex without re-implementing the check.
 */
const cloudAgentRelaxedAttachmentFilenameShapeSchema = z
  .string()
  .regex(CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX);

/**
 * Filename schema that combines the relaxed regex with the deny-list check.
 * Used by every layer that accepts an R2 object basename.
 */
export const cloudAgentRelaxedAttachmentFilenameSchema = z.string().superRefine((value, ctx) => {
  const shape = cloudAgentRelaxedAttachmentFilenameShapeSchema.safeParse(value);
  if (!shape.success) {
    ctx.addIssue({
      code: 'custom',
      message:
        'Attachment filename must be a UUID with a 1-16 character lowercase alphanumeric extension',
      path: [],
    });
    return;
  }
  const suffix = value.slice(value.lastIndexOf('.') + 1).toLowerCase();
  if (DENIED_EXTENSION_SET.has(suffix)) {
    ctx.addIssue({
      code: 'custom',
      message: `Attachment extension "${suffix}" is not allowed`,
      path: [],
    });
  }
});

/**
 * Send-time attachment reference (`prepareSession`, `sendMessage`). Accepts
 * every basename the upload presign can issue, so a file uploaded with a
 * relaxed extension is not rejected when the message is sent.
 */
export const cloudAgentAttachmentsSchema = z.object({
  path: z.uuid(),
  files: z
    .array(cloudAgentRelaxedAttachmentFilenameSchema)
    .min(1)
    .max(CLOUD_AGENT_ATTACHMENT_MAX_COUNT),
});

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
    extension: z
      .string()
      .regex(CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX)
      .superRefine((extension, ctx) => {
        if (DENIED_EXTENSION_SET.has(extension.toLowerCase())) {
          ctx.addIssue({
            code: 'custom',
            message: `Attachment extension "${extension}" is not allowed`,
            path: [],
          });
        }
      })
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.extension) {
      if (!CLOUD_AGENT_ATTACHMENT_RELAXED_CONTENT_TYPE_REGEX.test(data.contentType)) {
        ctx.addIssue({
          code: 'custom',
          path: ['contentType'],
          message: 'contentType must match type/subtype',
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

// Encrypted envelope shape (the shared limits module carries only the caps).
const encryptedEnvelopeInputSchema = z.object({
  encryptedData: z.string().max(MAX_ENCRYPTED_DATA_LENGTH),
  encryptedDEK: z.string().max(MAX_ENCRYPTED_DEK_LENGTH),
  algorithm: z.literal('rsa-aes-256-gcm'),
  version: z.literal(1),
});

// MCP env / remote-header value: plain string or encrypted envelope. Plain
// strings pass straight through to the sandbox; envelopes are decrypted
// per key by the worker before materializing KILO_CONFIG_CONTENT.mcp.
const mcpSecretValueSchema = z.union([z.string().max(4096), encryptedEnvelopeInputSchema]);

// Local MCP server configuration (runs a command).
const mcpLocalServerConfigSchema = z
  .object({
    type: z.literal('local'),
    command: mcpCommandSchema,
    environment: mcpEnvOrHeadersRecordSchema(mcpSecretValueSchema).optional(),
    enabled: z.boolean().optional(),
    timeout: z.number().min(1).max(3_600_000).optional(),
  })
  .strict();

// Remote MCP server configuration (connects to a URL).
const mcpRemoteServerConfigSchema = z
  .object({
    type: z.literal('remote'),
    url: mcpRemoteUrlSchema,
    headers: mcpEnvOrHeadersRecordSchema(mcpSecretValueSchema).optional(),
    enabled: z.boolean().optional(),
    timeout: z.number().min(1).max(3_600_000).optional(),
  })
  .strict();

// Runtime skill input (materialized to SKILL.md + companion files in the sandbox)
const runtimeSkillSchemaMax = MAX_SKILL_MARKDOWN_LENGTH;
export const runtimeSkillInputSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(MAX_SKILL_NAME_LENGTH)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'Skill name must be a slug'),
  rawMarkdown: z.string().min(1).max(runtimeSkillSchemaMax),
  /** Companion files keyed by relative path, excluding SKILL.md. */
  files: z
    .record(z.string().max(200), z.string().max(runtimeSkillSchemaMax))
    .refine(
      files => Object.keys(files).length <= MAX_RUNTIME_SKILL_COMPANION_FILES,
      `A skill may have at most ${MAX_RUNTIME_SKILL_COMPANION_FILES} companion files`
    )
    .refine(
      files =>
        Object.values(files).reduce((total, content) => total + content.length, 0) <=
        MAX_RUNTIME_SKILL_COMPANION_FILES_TOTAL,
      `A skill's companion files may total at most ${MAX_RUNTIME_SKILL_COMPANION_FILES_TOTAL} characters`
    )
    .optional(),
});

/** Permission schema — mirrors the CLI's AgentConfig.permission shape. */
const permissionActionSchema = z.enum(['allow', 'ask', 'deny']);
const permissionActionOrNullSchema = z.union([permissionActionSchema, z.null()]);
const permissionRuleSchema = z.union([
  permissionActionOrNullSchema,
  z.record(z.string(), permissionActionOrNullSchema),
]);
const permissionConfigSchema = z.union([
  permissionActionSchema,
  z.record(z.string(), permissionRuleSchema),
]);

/** Runtime agent input (materialized to KILO_CONFIG_CONTENT.agent.<slug>) */
export const runtimeAgentInputSchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(MAX_AGENT_SLUG_LENGTH)
    .regex(/^[a-z][a-z0-9-]*$/, 'Agent slug must start with a letter'),
  name: z.string().min(1).max(MAX_AGENT_NAME_LENGTH),
  config: z
    .object({
      prompt: z.string().max(50_000).optional(),
      description: z.string().max(2_000).optional(),
      mode: z.enum(['subagent', 'primary', 'all']).optional(),
      model: z.string().max(200).nullable().optional(),
      variant: z.string().max(50).optional(),
      temperature: z.number().optional(),
      top_p: z.number().optional(),
      steps: z.number().int().positive().optional(),
      hidden: z.boolean().optional(),
      disable: z.boolean().optional(),
      color: z.string().max(50).optional(),
      permission: permissionConfigSchema.optional(),
      options: z.record(z.string(), z.unknown()).optional(),
    })
    // Variant keys are model-specific, so a variant without a model has no
    // anchor — mirror the AgentConfigSchema invariant from @kilocode/db.
    .refine(c => !c.variant || (typeof c.model === 'string' && c.model.length > 0), {
      message: 'variant requires a model — variants are model-specific',
      path: ['variant'],
    }),
});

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
  .max(MAX_AGENT_SLUG_LENGTH)
  .regex(/^[a-z][a-z0-9-]*$/, 'Mode must be a slug');

/**
 * Thinking-effort variant for a model. Variants are model- and agent-specific
 * keys (the catalog's `opencode.variants`, or a stored profile agent's
 * `config.variant`), so only the stored length bound applies — the catalog
 * decides which keys exist, not this schema.
 */
export const agentVariantSchema = z.string().min(1).max(50);

// Combined MCP server configuration schema — CLI-native local/remote format
export const mcpServerConfigNextSchema = z.discriminatedUnion('type', [
  mcpLocalServerConfigSchema,
  mcpRemoteServerConfigSchema,
]);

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
  githubRepo: z
    .string()
    .regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/, 'Invalid repository format')
    .optional(),
  githubIntegrationId: z.uuid().optional(),
  gitlabProject: z
    .string()
    .regex(
      /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+$/,
      'Invalid project path format. Expected: group/project or group/subgroup/project'
    )
    .optional()
    .describe('GitLab project path (e.g., group/project or group/subgroup/project)'),
  expectedGitLabInstanceUrl: z.url().max(2048).optional(),
  bitbucketRepo: z
    .object({
      fullName: z
        .string()
        .regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/, 'Invalid Bitbucket repository'),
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
    .record(
      z.string().max(MAX_SESSION_ENV_VAR_KEY_LENGTH),
      z.string().max(MAX_SESSION_ENV_VAR_VALUE_LENGTH)
    )
    .refine(envVars => Object.keys(envVars).length <= MAX_ENV_VARS, {
      message: `Maximum ${MAX_ENV_VARS} environment variables allowed`,
    })
    .optional(),
  setupCommands: setupCommandsSchema.optional(),
  mcpServers: mcpServersRecordSchema(mcpServerConfigNextSchema).optional(),
  runtimeSkills: z.array(runtimeSkillInputSchema).max(MAX_PROFILE_SKILLS).optional(),
  runtimeAgents: z.array(runtimeAgentInputSchema).max(MAX_PROFILE_AGENTS).optional(),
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

const sessionMessageCompletionSourceNextSchema = z.enum([
  'assistant_message_event',
  'manual_compact_summarize',
  'idle_reconciliation',
  'wrapper_failure',
  'interrupt',
  'delivery_failure',
  'canceled',
]);

// Mirrors the Worker's public result contract without duplicating its strict
// validation. Non-strict here keeps a rolling deploy's reads forward
// compatible; the Worker remains the authority for the full shape.
export const baseGetMessageResultNextOutputSchema = z.object({
  cloudAgentSessionId: controlPlaneSessionIdNextSchema,
  messageId: messageIdNextSchema,
  status: z.enum(['queued', 'running', 'completed', 'failed', 'interrupted']),
  createdAt: z.number(),
  queuedAt: z.number().optional(),
  acceptedAt: z.number().optional(),
  terminalAt: z.number().optional(),
  completionSource: sessionMessageCompletionSourceNextSchema.optional(),
  failure: CloudAgentSafeFailureSchema.extend({ retryable: z.boolean() }).optional(),
  gateResult: z.enum(['pass', 'fail']).optional(),
  branch: z.string().optional(),
  preparation: z
    .object({
      status: z.enum(['running', 'completed', 'failed']),
      failedStepLabel: z.string().optional(),
      reason: z.string().max(CLOUD_AGENT_SAFE_FAILURE_MESSAGE_MAX_LENGTH).optional(),
    })
    .optional(),
  assistant: z
    .object({
      messageId: z.string(),
      text: z.string().optional(),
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

export const cloudAgentTerminalSizeSchema = z.object({
  cols: z.number().int().min(2).max(500),
  rows: z.number().int().min(2).max(200),
});

export const cloudAgentTerminalPtyIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/);

export const cloudAgentTerminalPtySchema = z.object({
  id: cloudAgentTerminalPtyIdSchema,
  title: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  status: z.enum(['running', 'exited']),
  pid: z.number().int(),
});

export const baseCreateTerminalNextSchema = z
  .object({
    cloudAgentSessionId: z.string(),
  })
  .extend(cloudAgentTerminalSizeSchema.partial().shape)
  .refine(data => (data.cols === undefined) === (data.rows === undefined), {
    message: 'cols and rows must be provided together',
  });

export const baseResizeTerminalNextSchema = z
  .object({
    cloudAgentSessionId: z.string(),
    ptyId: cloudAgentTerminalPtyIdSchema,
  })
  .extend(cloudAgentTerminalSizeSchema.shape);

export const baseCloseTerminalNextSchema = z.object({
  cloudAgentSessionId: z.string(),
  ptyId: cloudAgentTerminalPtyIdSchema,
});

export const baseCreateTerminalNextOutputSchema = z.object({
  pty: cloudAgentTerminalPtySchema,
  ptyId: cloudAgentTerminalPtyIdSchema,
  wsUrl: z.string().min(1),
  ticket: z.string().min(1),
  expiresAt: z.number().int().positive(),
});

export const baseRefreshTerminalTicketNextSchema = z.object({
  cloudAgentSessionId: z.string(),
  ptyId: cloudAgentTerminalPtyIdSchema,
});

export const baseRefreshTerminalTicketNextOutputSchema = z.object({
  wsUrl: z.string().min(1),
  ticket: z.string().min(1),
  expiresAt: z.number().int().positive(),
});

export const baseResizeTerminalNextOutputSchema = z.object({
  pty: cloudAgentTerminalPtySchema,
});

export const baseCloseTerminalNextOutputSchema = z.object({
  success: z.boolean(),
});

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
  worktreeId?: `worktree_${string}`;
  cloudAgentSessionId?: `workspace_${string}`;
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
export const executionStatusNextSchema = z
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

// Output schema for getSession (sanitized, no secrets)
export const baseGetSessionNextOutputSchema = z.object({
  // Session identifiers
  sessionId: z.string(),
  kiloSessionId: kiloSessionIdSchema.optional(),
  userId: z.string(),
  orgId: z.string().optional(),
  sandboxId: z.string().optional(),
  environmentId: z.string().uuid().optional(),
  title: cloudSessionMetadataSchema.shape.title,
  associatedPr: cloudSessionMetadataSchema.shape.associatedPr,
  totalCostMicrodollars: cloudSessionMetadataSchema.shape.totalCostMicrodollars,
  createdOnPlatform: cloudSessionMetadataSchema.shape.createdOnPlatform,
  profileId: cloudSessionMetadataSchema.shape.profileId,

  // Worktree ownership (present only for worktree sessions)
  worktreeId: z.string().nullable().optional(),
  parentSessionId: z.string().nullable().optional(),
  cloudAgentSessionScopeId: z.string().nullable().optional(),
  parentCloudAgentSessionId: z.string().optional(),

  // Repository info (no tokens)
  githubRepo: z.string().optional(),
  gitUrl: z.string().optional(),
  platform: z.enum(['github', 'gitlab', 'bitbucket']).optional(),
  /** The GitHub connection this session's repository was prepared with. */
  githubIntegrationId: z.string().optional(),
  /** The Bitbucket workspace that owns this session's repository. */
  bitbucketWorkspaceUuid: z.string().optional(),
  /** The Bitbucket repository this session was prepared for. */
  bitbucketRepositoryUuid: z.string().optional(),

  // Execution params
  prompt: z.string().optional(),
  mode: z.string().optional(),
  model: z.string().optional(),
  variant: z.string().optional(),
  autoCommit: z.boolean().optional(),
  upstreamBranch: z.string().optional(),
  branchName: z.string().optional(),

  /** Custom agents stored on this session, including agents excluded from the chat picker. */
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
    .optional(),

  // Execution status (grouped for cleaner API)
  execution: executionStatusNextSchema,

  // Setup authority facts read back from a session. Mirrors
  // cloud-agent-next/router/schemas.ts.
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

  // Route readiness for terminal ownership. Mirrors cloud-agent-next/router/schemas.ts.
  routeReady: z.boolean().optional(),

  // Session Sync refused hosted storage for this chat, so its history cannot be saved.
  // Mirrors cloud-agent-next/router/schemas.ts.
  hostedStorageLimit: z.boolean().optional(),

  // Callback configuration is intentionally NOT exposed: the stored target
  // may carry service-to-service auth headers (e.g. X-Internal-Secret used
  // by Worker callback ingresses), and `getSession` is reachable by the
  // session's owning user. Mirrors cloud-agent-next/router/schemas.ts.

  // Initial message ID for correlation
  initialMessageId: messageIdNextSchema.optional(),

  // Versioning
  timestamp: z.number(),
  version: z.number(),

  /** Durability watermark: newest persisted event ID from the session event log. */
  latestEventId: z.number().int().positive().nullable().optional(),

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
  response: z.enum(['once', 'always', 'reject']),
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
