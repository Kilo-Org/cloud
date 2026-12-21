import { setupCommandsSchema } from '@kilocode/cloud-agent-profile/setup-script';
import {
  MAX_PROFILE_VARS,
  MAX_SESSION_ENV_VAR_KEY_LENGTH,
  MAX_SESSION_ENV_VAR_VALUE_LENGTH,
} from '@kilocode/app-shared/agent-profile';
import type { AttachmentsSchema } from '@kilocode/worker-utils/cloud-agent-attachments';
export {
  AttachmentsSchema,
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
} from '@kilocode/worker-utils/cloud-agent-attachments';
import { environmentSetupCommandCountSchema } from '../shared/setup-script.js';
import {
  PersistedRuntimeSkillsSchema,
  PersistedRuntimeAgentsSchema,
  RuntimeBuiltinAgentsSchema,
  RuntimeModelContextLimitsSchema,
  RuntimeKiloCommandsSchema,
  RuntimeInstructionsSchema,
} from '../shared/runtime-profile.js';
export * from '../shared/runtime-profile.js';
import * as z from 'zod';
import { aadBoundGcpKmsEnvelopeSchema } from '@kilocode/encryption/gcp-kms';
import { webSearchProviderSchema } from '../shared/web-search-provider.js';
import { networkSecretsSchema } from '@kilocode/worker-utils/network-secrets';
import { MESSAGE_ID_FORMAT_DESCRIPTION, MESSAGE_ID_PATTERN } from '../session/message-id.js';
import { AgentVariantSchema, Limits } from '../schema.js';
import { isValidSandboxId } from '../sandbox-id.js';
import {
  MAX_ENCRYPTED_DATA_LENGTH,
  MAX_ENCRYPTED_DEK_LENGTH,
  mcpCommandSchema,
  mcpEnvOrHeadersRecordSchema,
  mcpRemoteUrlSchema,
  mcpServersRecordSchema,
} from '../shared/prepare-session-limits.js';
import {
  MODEL_ID_FORMAT_DESCRIPTION,
  MODEL_ID_MAX_LENGTH,
  MODEL_ID_PATTERN,
} from '@kilocode/worker-utils/cloud-agent-next-client';
import {
  SECURITY_CALLBACK_BINDING_TARGET,
  SecurityCallbackAttemptSchema,
} from '@kilocode/worker-utils/security-callback-binding';

/**
 * Schema for callback target configuration.
 * Defined here to avoid circular dependency with router/schemas.ts.
 */
export const CallbackTargetSchema = z
  .object({
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).optional(),
    launchingSessionId: z.string().optional(),
    securityCallback: SecurityCallbackAttemptSchema.optional(),
  })
  .refine(
    target =>
      target.url === SECURITY_CALLBACK_BINDING_TARGET
        ? target.securityCallback !== undefined &&
          target.headers === undefined &&
          target.launchingSessionId === undefined
        : target.securityCallback === undefined,
    'Invalid security callback binding target'
  );

export type Attachments = z.infer<typeof AttachmentsSchema>;

/**
 * Schema for encrypted secret envelope (RSA + AES envelope encryption).
 * Matches the EncryptedEnvelope type from kilocode-backend.
 * Defined here to avoid circular dependency with router/schemas.ts.
 */
export const EncryptedSecretEnvelopeSchema = z.object({
  encryptedData: z.string().max(MAX_ENCRYPTED_DATA_LENGTH).describe('AES-encrypted value (base64)'),
  encryptedDEK: z.string().max(MAX_ENCRYPTED_DEK_LENGTH).describe('RSA-encrypted DEK (base64)'),
  algorithm: z.literal('rsa-aes-256-gcm'),
  version: z.literal(1),
});

export type EncryptedSecretEnvelope = z.infer<typeof EncryptedSecretEnvelopeSchema>;

const MAX_KMS_KEY_VERSION_NAME_LENGTH = 512;

/**
 * A secret envelope the Worker stored after it read the row: a legacy RSA
 * envelope, or a GCP KMS envelope bound to the row AAD the profile reader
 * derived. Only the Worker's own reads produce the KMS form; a caller's
 * request accepts legacy RSA envelopes only, so a caller can never choose the
 * AAD a KMS envelope is opened under.
 */
export const StoredSecretEnvelopeSchema = z.union([
  EncryptedSecretEnvelopeSchema,
  // The same ciphertext budget as a legacy envelope; the AAD and wrapped DEK keep their own caps.
  aadBoundGcpKmsEnvelopeSchema.refine(
    envelope =>
      envelope.ciphertext.length <= MAX_ENCRYPTED_DATA_LENGTH &&
      envelope.kmsKeyVersionName.length <= MAX_KMS_KEY_VERSION_NAME_LENGTH,
    'KMS envelope exceeds the stored secret limits'
  ),
]);

export type StoredSecretEnvelope = z.infer<typeof StoredSecretEnvelopeSchema>;

/**
 * A single MCP env value or remote header value. Plain strings are passed
 * through verbatim; encrypted envelopes are decrypted by the worker just
 * before materializing `KILO_CONFIG_CONTENT.mcp`. Callers mix the two per
 * key: secrets travel as envelopes, non-sensitive config (locale, paths,
 * public IDs, …) travels as plain strings.
 */
export const MCPSecretValueSchema = z.union([
  z.string().max(Limits.MAX_ENV_VAR_VALUE_LENGTH),
  EncryptedSecretEnvelopeSchema,
]);

/** A stored MCP env or header value: a plain string or a stored secret envelope. */
export const StoredMCPSecretValueSchema = z.union([
  z.string().max(Limits.MAX_ENV_VAR_VALUE_LENGTH),
  StoredSecretEnvelopeSchema,
]);

export type MCPSecretValue = z.infer<typeof StoredMCPSecretValueSchema>;

/**
 * Schema for encrypted secrets - a record of key names to encrypted envelopes.
 * Used to pass profile secrets securely from backend to cloud-agent worker.
 */
export const EncryptedSecretsSchema = z
  .record(z.string().max(Limits.MAX_ENV_VAR_KEY_LENGTH), EncryptedSecretEnvelopeSchema)
  .refine(obj => Object.keys(obj).length <= Limits.MAX_ENV_VARS, {
    message: `Maximum ${Limits.MAX_ENV_VARS} encrypted secrets allowed`,
  });

/** The encrypted secrets a session stores: legacy RSA or AAD-bound KMS envelopes. */
export const StoredEncryptedSecretsSchema = z
  .record(z.string().max(Limits.MAX_ENV_VAR_KEY_LENGTH), StoredSecretEnvelopeSchema)
  .refine(obj => Object.keys(obj).length <= Limits.MAX_ENV_VARS, {
    message: `Maximum ${Limits.MAX_ENV_VARS} encrypted secrets allowed`,
  });

export type EncryptedSecrets = z.infer<typeof StoredEncryptedSecretsSchema>;

const forbiddenGitBranchCharacters = new Set(['~', '^', ':', '?', '*', '[', '\\', "'"]);

function containsForbiddenGitBranchCharacter(value: string): boolean {
  for (const character of value) {
    const charCode = character.charCodeAt(0);
    if (charCode <= 32 || charCode === 127 || forbiddenGitBranchCharacters.has(character)) {
      return true;
    }
  }

  return false;
}

function isShellSafeGitBranchName(value: string): boolean {
  if (value === '@') return false;
  if (value.startsWith('-') || value.startsWith('/') || value.endsWith('/')) return false;
  if (value.endsWith('.') || value.includes('..') || value.includes('//')) return false;
  if (value.includes('@{') || containsForbiddenGitBranchCharacter(value)) return false;

  return value
    .split('/')
    .every(segment => segment.length > 0 && !segment.startsWith('.') && !segment.endsWith('.lock'));
}

export const branchNameSchema = z
  .string()
  .min(1, 'Branch name cannot be empty')
  .max(255, 'Branch name too long')
  .refine(
    isShellSafeGitBranchName,
    'Branch name must be a valid shell-safe Git branch or review ref'
  );

export const modelIdSchema = z
  .string()
  .min(1, 'Model ID cannot be empty')
  .max(MODEL_ID_MAX_LENGTH, 'Model ID too long')
  .regex(MODEL_ID_PATTERN, MODEL_ID_FORMAT_DESCRIPTION);

/**
 * MCP Server configuration schema — CLI-native local/remote discriminated union.
 * Each local env value or remote header value is either a plain string or an
 * encrypted envelope; the worker decrypts envelope-shaped values per key when
 * materializing the `KILO_CONFIG_CONTENT.mcp` block for the sandbox session.
 */
function mcpServerConfigSchema<ValueSchema extends z.ZodType<MCPSecretValue>>(value: ValueSchema) {
  return z.discriminatedUnion('type', [
    z
      .object({
        type: z.literal('local'),
        command: mcpCommandSchema,
        environment: mcpEnvOrHeadersRecordSchema(value).optional(),
        enabled: z.boolean().optional(),
        timeout: z.number().min(1).max(3_600_000).optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal('remote'),
        url: mcpRemoteUrlSchema,
        headers: mcpEnvOrHeadersRecordSchema(value).optional(),
        enabled: z.boolean().optional(),
        timeout: z.number().min(1).max(3_600_000).optional(),
      })
      .strict(),
  ]);
}

/** A caller's MCP server: secret values are legacy RSA envelopes only. */
export const MCPServerConfigSchema = mcpServerConfigSchema(MCPSecretValueSchema);

/** A stored MCP server: secret values may also be AAD-bound KMS envelopes. */
export const StoredMCPServerConfigSchema = mcpServerConfigSchema(StoredMCPSecretValueSchema);

/** Discriminated payload for the initial execution on a newly-prepared session. */
export const InitialExecutionPayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('prompt'),
    prompt: z.string().min(1),
    mode: z.string().min(1),
    model: z.string().min(1),
    variant: AgentVariantSchema.optional(),
  }),
  z.object({
    type: z.literal('command'),
    command: z.string().min(1),
    arguments: z.string().default(''),
  }),
]);

export type InitialExecutionPayload = z.infer<typeof InitialExecutionPayloadSchema>;

/**
 * Schema for the profile-derived configuration bundle persisted with a
 * session. Current metadata stores this under the nested `profile` key.
 * Legacy flat profile fields are normalized by `parseSessionMetadata`.
 */
const SharedSessionProfileFields = {
  envVars: z
    .record(
      z.string().max(MAX_SESSION_ENV_VAR_KEY_LENGTH),
      z.string().max(MAX_SESSION_ENV_VAR_VALUE_LENGTH)
    )
    .refine(obj => Object.keys(obj).length <= MAX_PROFILE_VARS, {
      message: `Maximum ${MAX_PROFILE_VARS} environment variables allowed`,
    })
    .optional(),
  encryptedSecrets: StoredEncryptedSecretsSchema.optional(),
  setupCommands: setupCommandsSchema.optional(),
  mcpServers: mcpServersRecordSchema(StoredMCPServerConfigSchema).optional(),
  /**
   * Stored bundles are read with the path rule's tolerance for skills and for
   * agent slugs the CLI owns: a companion file written under an earlier rule,
   * and an agent entry with a reserved id, are dropped instead of failing the
   * whole payload. A caller's own skills and agents are validated with
   * `RuntimeSkillsSchema` and `RuntimeAgentsSchema`.
   */
  runtimeSkills: PersistedRuntimeSkillsSchema,
  runtimeAgents: PersistedRuntimeAgentsSchema,
  builtinAgents: RuntimeBuiltinAgentsSchema.optional(),
  modelContextLimits: RuntimeModelContextLimitsSchema.optional(),
  webSearchDisabled: z.literal(true).optional(),
  webSearchProvider: webSearchProviderSchema.optional(),
};

export const SessionProfileBundleSchema = z.object({
  resolvedProfileId: z.uuid().optional(),
  ...SharedSessionProfileFields,
  networkSecrets: networkSecretsSchema.optional(),
  /**
   * The environment's start commands. They run after setup in every prepared
   * workspace, including one whose environment snapshot already ran setup.
   */
  startCommands: setupCommandsSchema.optional(),
  /**
   * How many leading `setupCommands` are the environment's own. A session that
   * adopts an environment snapshot skips them, because the snapshot ran them.
   */
  environmentSetupCommandCount: environmentSetupCommandCountSchema.optional(),
  kiloCommands: RuntimeKiloCommandsSchema.optional(),
  runtimeInstructions: RuntimeInstructionsSchema.optional(),
});

export type SessionProfileBundle = z.infer<typeof SessionProfileBundleSchema>;

/**
 * Legacy flat CloudAgentSession metadata schema.
 * Current storage reads and writes go through `session-metadata.ts`, which
 * converts this shape to the grouped SessionMetadata boundary type.
 */
export const MetadataSchema = z.object({
  version: z.number(),
  sessionId: z.string(),
  orgId: z.string().optional(),
  userId: z.string(),
  botId: z.string().optional(),
  kilocodeToken: z.string().optional(),
  timestamp: z.number(),
  githubRepo: z.string().optional(),
  githubToken: z.string().optional(),
  githubInstallationId: z.string().optional(),
  githubAppType: z.enum(['standard', 'lite']).optional(),
  gitUrl: z.string().optional(),
  gitToken: z.string().optional(),
  platform: z.enum(['github', 'gitlab']).optional(),
  gitlabTokenManaged: z.boolean().optional(),
  /**
   * Profile-derived configuration (envVars, encryptedSecrets, MCP servers,
   * setup commands, runtime skills/agents). This nested form is what
   * older grouped profile form. Current metadata uses the schema in
   * `session-metadata.ts`; the flat fields below are retained only for
   * legacy record parsing.
   */
  profile: SessionProfileBundleSchema.optional(),
  ...SharedSessionProfileFields,
  upstreamBranch: branchNameSchema.optional(),
  kiloSessionId: z.string().optional(),
  createdOnPlatform: z.string().max(100).optional(),

  // Execution params
  prompt: z.string().max(Limits.MAX_PROMPT_LENGTH).optional(),
  // Mode accepts built-in slugs plus any custom slug from runtimeAgents.
  mode: z.string().max(Limits.MAX_RUNTIME_AGENT_SLUG_LENGTH).optional(),
  model: z.string().optional(),
  variant: AgentVariantSchema.optional(),
  autoCommit: z.boolean().optional(),
  condenseOnComplete: z.boolean().optional(),
  appendSystemPrompt: z.string().max(10000).optional(),
  shallow: z.boolean().optional(),
  gateThreshold: z.enum(['off', 'all', 'warning', 'critical']).optional(),

  // Lifecycle
  preparedAt: z.number().optional(),
  initiatedAt: z.number().optional(),

  // Callback configuration
  callbackTarget: CallbackTargetSchema.optional(),

  // Kilo server lifecycle tracking
  kiloServerLastActivity: z.number().optional(),

  // Workspace metadata (set during prepareSession)
  workspacePath: z.string().optional(),
  sessionHome: z.string().optional(),
  branchName: z.string().optional(),
  sandboxId: z
    .string()
    .refine(isValidSandboxId, 'Invalid sandboxId format')
    .transform(s => s)
    .optional(),
  devcontainer: z
    .object({
      workspacePath: z.string(),
      innerWorkspaceFolder: z.string(),
      wrapperPort: z.number().int().min(1).max(65535),
      configPath: z.string(),
    })
    .optional(),

  // Initial message ID for correlation
  initialMessageId: z.string().regex(MESSAGE_ID_PATTERN, MESSAGE_ID_FORMAT_DESCRIPTION).optional(),

  // Discriminated payload for the first execution (prompt or command)
  initialPayload: InitialExecutionPayloadSchema.optional(),
});
