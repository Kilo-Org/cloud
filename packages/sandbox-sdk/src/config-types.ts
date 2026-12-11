import { z } from 'zod';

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
const MAX_PROFILE_COMMANDS = 20;
const MAX_PROFILE_COMMAND_LENGTH = 500;
const MAX_PROFILE_VARS = ENVIRONMENT_LIMITS.MAX_VARS;
const setupScriptSchema = z.string().max(16000);
const SELECTABLE_SANDBOX_ALLOCATIONS = [
  'cloudflare-containers-standard-3',
  'cloudflare-containers-standard-4',
  'vercel-small',
  'vercel-large',
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
] as const;

const egressModeSchema = z.enum(['unrestricted', 'allowlist']);
const egressDomainSchema = z
  .string()
  .max(254)
  .regex(/^[A-Za-z0-9.-]+$/);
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
  egressAllowlist: z.array(egressDomainSchema).max(100).optional(),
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
  .refine(vars => Object.keys(vars).length <= ENVIRONMENT_LIMITS.MAX_VARS);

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

const environmentRequiredHostsSchema = z.array(egressDomainSchema).max(ENVIRONMENT_LIMITS.MAX_VARS);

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

const createEnvironmentBodySchema = z.strictObject({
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
});

const updateEnvironmentBodySchema = z.strictObject({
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
      config: z.record(z.string(), z.unknown()),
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
const ENVIRONMENT_BUILD_PUBLIC_STATES = [
  'queued',
  'preparing',
  'capturing',
  'publishing',
  'stopping',
  'succeeded',
  'failed',
  'canceled',
  'obsolete',
] as const;

const environmentBuildSummarySchema = z
  .object({
    buildId: z.string().uuid(),
    revision: z.number().int().positive(),
    trigger: z.enum(['manual', 'session']),
    state: z.enum(ENVIRONMENT_BUILD_PUBLIC_STATES),
    /** The terminal state a stopping build enters once cleanup is confirmed. */
    outcome: z.enum(['succeeded', 'failed', 'canceled', 'obsolete']).nullable(),
    step: z.enum(['clone', 'setup', 'cleanup', 'archive']).nullable(),
    failureReason: z.string().nullable(),
    failureDetail: z.string().nullable(),
    sourceCommit: z.string().nullable(),
    sourceBranch: z.string().nullable(),
    setupDurationMs: z.number().int().nonnegative().nullable(),
    createdAt: z.number().int(),
    finishedAt: z.number().int().nullable(),
    cleanup: z.enum(['not_started', 'pending', 'confirmed', 'failing']),
    logTruncated: z.boolean(),
  })
  .strict();

const environmentSnapshotSummarySchema = z
  .object({
    buildId: z.string().uuid(),
    revision: z.number().int().positive(),
    /** A V2 snapshot leaves the singleton commit and branch null. */
    sourceCommit: z.string().nullable(),
    sourceBranch: z.string().nullable(),
    /** The commit each repository of a V2 snapshot was built at; absent for V1. */
    repositories: z
      .array(z.object({ repoFullName: z.string(), commit: z.string() }).strict())
      .optional(),
    capturedAt: z.number().int(),
    size: z.number().nonnegative().nullable(),
    setupDurationMs: z.number().int().nonnegative(),
    /**
     * `revision`: a newer configuration exists; `age`: older than the refresh age;
     * `image`: built for another sandbox image or runtime ABI. A snapshot from an
     * earlier image stays usable; one for another runtime ABI does not.
     */
    stale: z.enum(['revision', 'age', 'image']).nullable(),
    expiresAt: z.number().int(),
  })
  .strict();

const environmentBuildStatusSchema = z
  .object({
    environmentId: z.string().uuid(),
    /** False when the environment's provider cannot build snapshots. */
    supported: z.boolean(),
    unsupportedReason: z.string().nullable(),
    configurationRevision: z.number().int().positive(),
    activeBuild: environmentBuildSummarySchema.nullable(),
    latestBuild: environmentBuildSummarySchema.nullable(),
    published: environmentSnapshotSummarySchema.nullable(),
    automaticBackoff: z
      .object({
        revision: z.number().int().positive(),
        failures: z.number().int().nonnegative(),
        nextAttemptAt: z.number().int(),
      })
      .strict()
      .nullable(),
    /** A fresh session start that takes longer than this times out. */
    sessionPreparationBudgetMs: z.number().int().positive(),
  })
  .strict();

const environmentBuildLogsSchema = z
  .object({
    buildId: z.string().uuid(),
    lines: z.array(z.object({ seq: z.number().int(), text: z.string() }).strict()),
    /** Pass back to read the following lines. */
    nextCursor: z.number().int().nonnegative(),
    truncated: z.boolean(),
    /** The build is terminal: no more lines will arrive. */
    complete: z.boolean(),
  })
  .strict();

const environmentBuildAcceptedSchema = z.object({
  status: z.literal('accepted'),
  buildId: z.uuid(),
  created: z.boolean(),
});

const environmentBuildCancelResultSchema = z
  .object({ status: z.enum(['canceling', 'canceled', 'not_active']) })
  .strict();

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
