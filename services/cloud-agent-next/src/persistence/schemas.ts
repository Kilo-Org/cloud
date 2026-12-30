import { setupCommandsSchema } from '@kilocode/cloud-agent-profile/setup-script';
import type { AttachmentsSchema } from '@kilocode/worker-utils/cloud-agent-attachments';
export {
  AttachmentsSchema,
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
} from '@kilocode/worker-utils/cloud-agent-attachments';
import { environmentSetupCommandCountSchema } from '../shared/setup-script.js';
import { branchNameSchema } from '../shared/git-branch.js';
export { branchNameSchema };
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
import {
  aadBoundGcpKmsEnvelopeSchema,
  createEncryptedEnvelopeSchema,
} from '@kilocode/encryption/gcp-kms';
import { webSearchProviderSchema } from '@kilocode/app-shared/cloud-agent';
import { MAX_SESSION_ENV_VAR_VALUE_LENGTH } from '@kilocode/app-shared/agent-profile';
import { networkSecretsSchema } from '@kilocode/worker-utils/network-secrets';
import { GitHubAppTypeSchema } from '@kilocode/worker-utils/github-authorization';
import { MESSAGE_ID_FORMAT_DESCRIPTION, MESSAGE_ID_PATTERN } from '../session/message-id.js';
import { Limits } from '../schema.js';
import { isValidSandboxId } from '../sandbox-id.js';
import {
  MAX_ENCRYPTED_DATA_LENGTH,
  PREPARE_SESSION_ENCRYPTED_ENVELOPE_OPTIONS,
  mcpPlainSecretValueSchema,
  mcpServerConfigSchema,
  mcpServersRecordSchema,
  storedMcpTimeoutSchema,
} from '../shared/prepare-session-limits.js';
import { modelIdSchema } from '@kilocode/worker-utils/cloud-agent-next-client';
export { modelIdSchema };
import {
  agentVariantSchema,
  commandSendPayloadSchema,
  promptSendPayloadSchema,
} from '../shared/execution-payload.js';
import { CallbackTargetSchema } from '../callbacks/types.js';
export { CallbackTargetSchema };

export type Attachments = z.infer<typeof AttachmentsSchema>;

/**
 * Schema for encrypted secret envelope (RSA + AES envelope encryption).
 * Matches the EncryptedEnvelope type from kilocode-backend.
 * Defined here to avoid circular dependency with router/schemas.ts.
 */
export const EncryptedSecretEnvelopeSchema = createEncryptedEnvelopeSchema(
  PREPARE_SESSION_ENCRYPTED_ENVELOPE_OPTIONS
);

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
  mcpPlainSecretValueSchema,
  EncryptedSecretEnvelopeSchema,
]);

/** A stored MCP env or header value: a plain string or a stored secret envelope. */
export const StoredMCPSecretValueSchema = z.union([
  mcpPlainSecretValueSchema,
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

/**
 * MCP Server configuration schema — CLI-native local/remote discriminated union.
 * Each local env value or remote header value is either a plain string or an
 * encrypted envelope; the worker decrypts envelope-shaped values per key when
 * materializing the `KILO_CONFIG_CONTENT.mcp` block for the sandbox session.
 * A caller's MCP server carries legacy RSA envelopes only.
 */
export const MCPServerConfigSchema = mcpServerConfigSchema(MCPSecretValueSchema);

/**
 * A stored MCP server: secret values may also be AAD-bound KMS envelopes, and
 * legacy records may carry a fractional timeout that must stay readable.
 */
export const StoredMCPServerConfigSchema = mcpServerConfigSchema(
  StoredMCPSecretValueSchema,
  storedMcpTimeoutSchema
);

/**
 * Discriminated payload for the initial execution on a newly-prepared session.
 * Derived from the canonical execution payloads while keeping previously stored
 * metadata readable: persisted prompt, mode, model, command, and arguments
 * predate the shared caps, and stored command payloads may carry optional
 * mode/model/variant selections.
 */
export const InitialExecutionPayloadSchema = z.discriminatedUnion('type', [
  promptSendPayloadSchema.extend({
    prompt: z.string().min(1),
    mode: z.string().min(1),
    model: z.string().min(1),
  }),
  commandSendPayloadSchema.extend({
    command: z.string().min(1),
    arguments: z.string().default(''),
    mode: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    variant: agentVariantSchema.optional(),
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
    .record(z.string().max(256), z.string().max(MAX_SESSION_ENV_VAR_VALUE_LENGTH))
    .refine(obj => Object.keys(obj).length <= 50, {
      message: 'Maximum 50 environment variables allowed',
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
  githubAppType: GitHubAppTypeSchema.optional(),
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
  variant: agentVariantSchema.optional(),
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
