import { z } from 'zod';
import {
  environmentBuildAcceptedSchema,
  environmentBuildCancelResultSchema,
  environmentBuildLogsSchema,
  environmentBuildStatusSchema,
  environmentBuildSummarySchema,
} from './environment-build-status.js';

// Public configuration DTOs from /v1/openapi.json. The server validates repository
// access, setup scripts and which destinations may receive network secrets.
const ENVIRONMENT_LIMITS = {
  MAX_NAME_LENGTH: 100,
  MAX_KEY_LENGTH: 128,
  MAX_PLAINTEXT_VALUE_LENGTH: 256,
  MAX_SECRET_VALUE_LENGTH: 8192,
  MAX_VARS: 50,
  MAX_COMMANDS: 1,
};
const ENVIRONMENT_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NETWORK_SECRET_LIMITS = { MAX_SECRETS: 20, MAX_HOSTS: 10 };
// Mirrors ENVIRONMENT_SETUP_LIMITS.MAX_REQUIRED_HOSTS in the shared contracts.
const MAX_REQUIRED_HOSTS = 50;
const MAX_PROFILE_COMMANDS = 20;
const MAX_PROFILE_COMMAND_LENGTH = 500;
const MAX_PROFILE_VARS = ENVIRONMENT_LIMITS.MAX_VARS;
const setupScriptSchema = z.string().max(16000);
const SELECTABLE_SANDBOX_ALLOCATIONS = [
  'cloudflare-containers-standard-3',
  'cloudflare-containers-standard-4',
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
] as const;

const egressModeSchema = z.enum(['unrestricted', 'allowlist']);

/** Mirrors isCanonicalEgressHostname in @kilocode/worker-utils/egress-allowlist. */
function isCanonicalEgressHostname(value: string): boolean {
  if (value.length > 253) return false;
  const labels = value.split('.');
  if (
    labels.length < 2 ||
    labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  ) {
    return false;
  }
  try {
    const hostname = new URL(`https://${value}`).hostname;
    return hostname === value && !/^\d+\.\d+\.\d+\.\d+$/.test(hostname);
  } catch {
    return false;
  }
}

const egressDomainSchema = z
  .string()
  .max(254)
  .regex(/^[A-Za-z0-9.-]+$/)
  .transform(value => value.toLowerCase().replace(/\.$/, ''))
  .refine(
    isCanonicalEgressHostname,
    'Expected an exact ASCII DNS hostname, not a URL, wildcard, or IP address'
  );
const egressAllowlistSchema = z
  .array(egressDomainSchema)
  .max(100)
  .transform(domains => [...new Set(domains)].sort());
const networkSecretStoredPolicySchema = z.object({
  allowedHosts: z.array(z.string().min(1).max(253)).min(1).max(NETWORK_SECRET_LIMITS.MAX_HOSTS),
  locations: z.array(z.literal('header')).length(1).default(['header']),
});
const networkSecretPolicySchema = z.strictObject({
  ...networkSecretStoredPolicySchema.shape,
  allowedHosts: z.array(egressDomainSchema).min(1).max(NETWORK_SECRET_LIMITS.MAX_HOSTS),
});
const networkSecretInputSchema = networkSecretPolicySchema.extend({
  key: z.string().max(128).regex(ENVIRONMENT_KEY_PATTERN),
  value: z.string().min(1).max(8192),
});
const networkSecretChangeSchema = z.union([
  networkSecretInputSchema,
  z.strictObject({ key: z.string().min(1).max(128), delete: z.literal(true) }),
]);
const repoFullName = z.string();
const environmentRepositoryEntrySchema = z.discriminatedUnion('platform', [
  z.object({ platform: z.literal('github'), repoFullName }),
  z.object({ platform: z.literal('gitlab'), repoFullName, gitlabCloneUrl: z.string() }),
  z.object({
    platform: z.literal('bitbucket'),
    repoFullName,
    bitbucketWorkspaceUuid: z.uuid(),
    bitbucketRepositoryUuid: z.uuid(),
  }),
]);

const environmentEgressPolicy = {
  egressMode: egressModeSchema.optional(),
  egressAllowlist: egressAllowlistSchema.optional(),
};

const environmentNameSchema = z.string().trim().min(1).max(ENVIRONMENT_LIMITS.MAX_NAME_LENGTH);

const environmentKeySchema = z
  .string()
  .max(ENVIRONMENT_LIMITS.MAX_KEY_LENGTH)
  .regex(ENVIRONMENT_KEY_PATTERN);

const environmentPlainVarsSchema = z
  .record(environmentKeySchema, z.string().max(ENVIRONMENT_LIMITS.MAX_PLAINTEXT_VALUE_LENGTH))
  .refine(vars => Object.keys(vars).length <= ENVIRONMENT_LIMITS.MAX_VARS, {
    message: `Maximum ${ENVIRONMENT_LIMITS.MAX_VARS} variables and secrets allowed`,
  });

const environmentSecretsSchema = z
  .record(environmentKeySchema, z.string().max(ENVIRONMENT_LIMITS.MAX_SECRET_VALUE_LENGTH))
  .refine(vars => Object.keys(vars).length <= ENVIRONMENT_LIMITS.MAX_VARS, {
    message: `Maximum ${ENVIRONMENT_LIMITS.MAX_VARS} variables and secrets allowed`,
  });

const environmentCommandsSchema = z
  .array(setupScriptSchema.min(1))
  .max(ENVIRONMENT_LIMITS.MAX_COMMANDS);

/** A change list can remove every stored secret and add a full set at once. */
const environmentSecretChangesSchema = z
  .array(
    z.union([
      z.strictObject({
        key: environmentKeySchema,
        value: z.string().max(ENVIRONMENT_LIMITS.MAX_SECRET_VALUE_LENGTH),
      }),
      z.strictObject({ key: environmentKeySchema, delete: z.literal(true) }),
    ])
  )
  .max(2 * ENVIRONMENT_LIMITS.MAX_VARS);

const environmentSandboxAllocationSchema = z.enum(SELECTABLE_SANDBOX_ALLOCATIONS).nullable();

const environmentRequiredHostsSchema = z.array(egressDomainSchema).max(MAX_REQUIRED_HOSTS);

/** One repository selected by a caller. GitLab names a project path, not a clone URL. */
const environmentRepositorySelectionSchema = z.discriminatedUnion('platform', [
  z.strictObject({ platform: z.literal('github'), fullName: z.string().min(1).max(500) }),
  z.strictObject({ platform: z.literal('gitlab'), projectPath: z.string().min(1).max(500) }),
  z.strictObject({
    platform: z.literal('bitbucket'),
    fullName: z.string().min(1).max(500),
    workspaceUuid: z.uuid(),
    repositoryUuid: z.uuid(),
  }),
]);

const environmentRepositorySelectionListSchema = z
  .array(environmentRepositorySelectionSchema)
  .min(1)
  .max(100);

const createEnvironmentBodySchema = z
  .strictObject({
    ...environmentEgressPolicy,
    name: environmentNameSchema,
    /** One repository: a V1 environment. */
    repository: environmentRepositorySelectionSchema.optional(),
    /** One or more repositories: a V2 environment. */
    repositories: environmentRepositorySelectionListSchema.optional(),
    plainVars: environmentPlainVarsSchema.optional(),
    secrets: environmentSecretsSchema.optional(),
    networkSecrets: z
      .array(networkSecretInputSchema)
      .max(NETWORK_SECRET_LIMITS.MAX_SECRETS)
      .optional(),
    commands: environmentCommandsSchema.optional(),
    startCommands: environmentCommandsSchema.optional(),
    sandboxAllocation: environmentSandboxAllocationSchema.optional(),
  })
  .refine(data => data.egressAllowlist === undefined || data.egressMode === 'allowlist', {
    message: 'egressAllowlist requires egressMode to be allowlist',
    path: ['egressAllowlist'],
  });

const updateEnvironmentBodySchema = z
  .strictObject({
    ...environmentEgressPolicy,
    name: environmentNameSchema.optional(),
    /** Replaces repositories, converting older environments when needed. */
    repositories: environmentRepositorySelectionListSchema.optional(),
    plainVars: environmentPlainVarsSchema.optional(),
    secrets: environmentSecretChangesSchema.optional(),
    networkSecrets: z
      .array(networkSecretChangeSchema)
      .max(2 * NETWORK_SECRET_LIMITS.MAX_SECRETS)
      .optional(),
    commands: environmentCommandsSchema.optional(),
    startCommands: environmentCommandsSchema.optional(),
    sandboxAllocation: environmentSandboxAllocationSchema.optional(),
    requiredHosts: environmentRequiredHostsSchema.optional(),
  })
  .refine(data => data.egressAllowlist === undefined || data.egressMode === 'allowlist', {
    message: 'egressAllowlist requires egressMode to be allowlist',
    path: ['egressAllowlist'],
  });

const environmentPlatformSchema = z.enum(['github', 'gitlab', 'bitbucket']);

const environmentV1IdentitySchema = {
  platform: environmentPlatformSchema,
  repoFullName: z.string(),
  gitlabCloneUrl: z.string().nullable(),
  bitbucketWorkspaceUuid: z.string().nullable(),
  bitbucketRepositoryUuid: z.string().nullable(),
  repositories: z.undefined().optional(),
};

const environmentV2IdentitySchema = {
  repositories: z.array(environmentRepositoryEntrySchema),
  platform: z.undefined().optional(),
  repoFullName: z.undefined().optional(),
  gitlabCloneUrl: z.undefined().optional(),
  bitbucketWorkspaceUuid: z.undefined().optional(),
  bitbucketRepositoryUuid: z.undefined().optional(),
};

const environmentSummaryBaseSchema = {
  id: z.uuid(),
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  plainVarCount: z.number(),
  secretCount: z.number(),
  commandCount: z.number(),
  configurationRevision: z.number(),
  sandboxAllocation: z.string().nullable(),
};

const environmentSummarySchema = z.union([
  z.object({ ...environmentSummaryBaseSchema, ...environmentV1IdentitySchema }),
  z.object({ ...environmentSummaryBaseSchema, ...environmentV2IdentitySchema }),
]);

const environmentResponseBaseSchema = {
  id: z.uuid(),
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  plainVars: z.array(
    z.object({
      key: z.string(),
      value: z.string(),
      createdAt: z.string(),
      updatedAt: z.string(),
    })
  ),
  commands: z.array(z.string()),
  startCommands: z.array(z.string()),
  secretKeys: z.array(z.string()),
  networkSecrets: z.array(networkSecretStoredPolicySchema.extend({ key: z.string() })).optional(),
  configurationRevision: z.number(),
  sandboxAllocation: z.string().nullable(),
  egressMode: egressModeSchema.nullable(),
  egressAllowlist: z.array(z.string()).nullable(),
  egressRequiredHosts: z.array(z.string()),
  isDraft: z.boolean(),
};

const environmentResponseSchema = z.union([
  z.object({ ...environmentResponseBaseSchema, ...environmentV1IdentitySchema }),
  z.object({ ...environmentResponseBaseSchema, ...environmentV2IdentitySchema }),
]);

const environmentListResponseSchema = z.object({
  items: z.array(environmentSummarySchema),
});

const createEnvironmentResponseSchema = z.object({ id: z.uuid() });

const updateEnvironmentResponseSchema = z.object({
  success: z.boolean(),
  configurationRevision: z.number(),
});

/** A build request names the saved revision it was prepared from. */
const requestEnvironmentBuildBodySchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
});

// Profiles

const profileNameSchema = z.string().min(1).max(100);
const profileDescriptionSchema = z.string().max(500);

const profileVarInputSchema = z.strictObject({
  key: z.string().min(1).max(256),
  value: z.string().max(10000),
  isSecret: z.boolean(),
  networkSecret: networkSecretPolicySchema.optional(),
});

/** The service drops whitespace-only rows before applying the cap; the schema counts those rows. */
const profileCommandsInputSchema = z
  .array(z.string().max(MAX_PROFILE_COMMAND_LENGTH))
  .max(MAX_PROFILE_COMMANDS + 1)
  .refine(
    commands =>
      commands.filter(command => command.trim().length > 0).length <= MAX_PROFILE_COMMANDS,
    { message: `Profiles are limited to ${MAX_PROFILE_COMMANDS} setup commands` }
  );

const createProfileBodySchema = z.strictObject({
  name: profileNameSchema,
  description: profileDescriptionSchema.optional(),
  vars: z.array(profileVarInputSchema).max(MAX_PROFILE_VARS).optional(),
  commands: profileCommandsInputSchema.optional(),
  setAsDefault: z.boolean().optional(),
});

const updateProfileBodySchema = z.strictObject({
  name: profileNameSchema.optional(),
  description: profileDescriptionSchema.optional(),
});

const profileSummarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  isDefault: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  varCount: z.number(),
  commandCount: z.number(),
  mcpServerCount: z.number(),
  skillCount: z.number(),
  agentCount: z.number(),
  kiloCommandCount: z.number(),
  instructionCount: z.number(),
});

const profileListResponseSchema = z.object({ items: z.array(profileSummarySchema) });

const profileVarResponseSchema = z.object({
  delivery: z.enum(['env', 'network']).optional(),
  allowedHosts: z.array(z.string()).nullable().optional(),
  locations: z.array(z.string()).nullable().optional(),
  key: z.string(),
  value: z.string(),
  isSecret: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const profileCommandResponseSchema = z.object({
  sequence: z.number(),
  command: z.string(),
});

const profileMcpServerResponseSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  type: z.enum(['local', 'remote']),
  enabled: z.boolean(),
  timeout: z.number().nullable(),
  config: z.union([
    z.object({
      command: z.array(z.string()),
      environment: z.record(z.string(), z.string()).optional(),
    }),
    z.object({
      url: z.string(),
      headers: z.record(z.string(), z.string()).optional(),
    }),
  ]),
  createdAt: z.string(),
  updatedAt: z.string(),
});

// Mirrors AgentConfigSchema in @kilocode/db/schema-types without adding a runtime dependency.
const permissionActionSchema = z.enum(['allow', 'ask', 'deny']);
const permissionActionOrNullSchema = z.union([permissionActionSchema, z.null()]);
const permissionRuleSchema = z.union([
  permissionActionOrNullSchema,
  z.record(z.string(), permissionActionOrNullSchema),
]);
const permissionConfigSchema = z.union([
  permissionActionSchema,
  z
    .object({
      read: permissionRuleSchema.optional(),
      edit: permissionRuleSchema.optional(),
      glob: permissionRuleSchema.optional(),
      grep: permissionRuleSchema.optional(),
      list: permissionRuleSchema.optional(),
      bash: permissionRuleSchema.optional(),
      task: permissionRuleSchema.optional(),
      external_directory: permissionRuleSchema.optional(),
      todowrite: permissionActionOrNullSchema.optional(),
      question: permissionActionOrNullSchema.optional(),
      webfetch: permissionActionOrNullSchema.optional(),
      websearch: permissionActionOrNullSchema.optional(),
      codesearch: permissionActionOrNullSchema.optional(),
      doom_loop: permissionActionOrNullSchema.optional(),
      lsp: permissionRuleSchema.optional(),
      skill: permissionRuleSchema.optional(),
      agent_manager: permissionRuleSchema.optional(),
    })
    .catchall(permissionRuleSchema),
]);
const agentVisibilitySchema = z.enum(['subagent', 'primary', 'all']);
const agentColorSchema = z.union([
  z.string().regex(/^#[0-9a-fA-F]{6}$/),
  z.enum(['primary', 'secondary', 'accent', 'success', 'warning', 'error', 'info']),
]);
const agentConfigSchema = z
  .object({
    prompt: z.string().max(50_000).optional(),
    description: z.string().max(2000).optional(),
    mode: agentVisibilitySchema.optional(),
    model: z.string().max(200).nullable().optional(),
    variant: z.string().max(50).optional(),
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    steps: z.number().int().positive().optional(),
    hidden: z.boolean().optional(),
    disable: z.boolean().optional(),
    color: agentColorSchema.optional(),
    permission: permissionConfigSchema.optional(),
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(c => !c.variant || (typeof c.model === 'string' && c.model.length > 0), {
    message: 'variant requires a model — variants are model-specific',
    path: ['variant'],
  });

const profileResponseSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  isDefault: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUsedAt: z.iso.datetime().nullable(),
  vars: z.array(profileVarResponseSchema),
  commands: z.array(profileCommandResponseSchema),
  mcpServers: z.array(profileMcpServerResponseSchema),
  skills: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      description: z.string().nullable(),
      sourceType: z.enum(['marketplace', 'custom', 'skills-sh']),
      sourceUrl: z.string().nullable(),
      rawMarkdown: z.string(),
      files: z.record(z.string(), z.string()),
      enabled: z.boolean(),
      createdAt: z.string(),
      updatedAt: z.string(),
    })
  ),
  agents: z.array(
    z.object({
      id: z.uuid(),
      slug: z.string(),
      name: z.string(),
      config: agentConfigSchema,
      createdAt: z.string(),
      updatedAt: z.string(),
    })
  ),
  kiloCommands: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      description: z.string().nullable(),
      template: z.string(),
      agent: z.string().nullable(),
      model: z.string().nullable(),
      subtask: z.boolean(),
      enabled: z.boolean(),
      sortOrder: z.number(),
      createdAt: z.string(),
      updatedAt: z.string(),
    })
  ),
  instructions: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      content: z.string(),
      enabled: z.boolean(),
      createdAt: z.string(),
      updatedAt: z.string(),
    })
  ),
});

const successResponseSchema = z.object({ success: z.boolean() });
const createProfileResponseSchema = z.object({ id: z.uuid() });

export const configInput = {
  environment: createEnvironmentBodySchema,
  environmentUpdate: updateEnvironmentBodySchema,
  profile: createProfileBodySchema,
  profileUpdate: updateProfileBodySchema,
  build: requestEnvironmentBuildBodySchema,
};

export const configWire = {
  environment: environmentResponseSchema,
  environments: environmentListResponseSchema,
  environmentCreated: createEnvironmentResponseSchema,
  environmentUpdated: updateEnvironmentResponseSchema,
  profile: profileResponseSchema,
  profiles: profileListResponseSchema,
  profileCreated: createProfileResponseSchema,
  success: successResponseSchema,
  build: environmentBuildAcceptedSchema,
  currentBuild: environmentBuildStatusSchema,
  buildById: environmentBuildSummarySchema,
  buildLogs: environmentBuildLogsSchema,
  buildCanceled: environmentBuildCancelResultSchema,
};
