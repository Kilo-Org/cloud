import { z } from 'zod';
import {
  egressDomainSchema,
  egressModeSchema,
  egressPolicySchema,
} from '@kilocode/worker-utils/egress-allowlist';
import {
  NETWORK_SECRET_LIMITS,
  networkSecretChangeSchema,
  networkSecretInputSchema,
  networkSecretPolicySchema,
  networkSecretStoredPolicySchema,
} from '@kilocode/worker-utils/network-secrets';
import { SELECTABLE_SANDBOX_ALLOCATIONS } from '@kilocode/worker-utils/sandbox-allocation';
import {
  MAX_PROFILE_DESCRIPTION_LENGTH,
  MAX_PROFILE_NAME_LENGTH,
} from '@kilocode/app-shared/agent-profile';
import {
  ENVIRONMENT_KEY_PATTERN,
  ENVIRONMENT_LIMITS,
  environmentRepositoryEntrySchema,
} from '../environment-contracts';
import { ENVIRONMENT_SETUP_LIMITS } from '../environment-setup-contracts';
import {
  filterWritableCommands,
  MAX_PROFILE_COMMAND_LENGTH,
  MAX_PROFILE_COMMANDS,
} from '../profile-commands-service';
import { MAX_PROFILE_VARS } from '../profile-vars-service';
import { setupScriptSchema } from '../setup-script';
import { profileSummarySchema } from './profiles';

/**
 * Canonical transport contracts for environments and profiles. The `/v1` API,
 * the web tRPC routers, and the OpenAPI document all validate through these
 * schemas so caps and shapes cannot drift between surfaces. Responses never
 * carry a secret value or an envelope; environments expose key names and
 * network-secret policies only.
 */

// Environments store network restrictions, but auditing is a session-only option.
export const environmentEgressPolicySchema = egressPolicySchema.safeExtend({
  egressAudit: z.never().optional(),
});

export const environmentNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(ENVIRONMENT_LIMITS.MAX_NAME_LENGTH);

export const environmentKeySchema = z
  .string()
  .max(ENVIRONMENT_LIMITS.MAX_KEY_LENGTH)
  .regex(ENVIRONMENT_KEY_PATTERN);

export const environmentPlainVarsSchema = z
  .record(environmentKeySchema, z.string().max(ENVIRONMENT_LIMITS.MAX_PLAINTEXT_VALUE_LENGTH))
  .refine(vars => Object.keys(vars).length <= ENVIRONMENT_LIMITS.MAX_VARS, {
    message: `Maximum ${ENVIRONMENT_LIMITS.MAX_VARS} variables and secrets allowed`,
  });

export const environmentSecretsSchema = z
  .record(environmentKeySchema, z.string().max(ENVIRONMENT_LIMITS.MAX_SECRET_VALUE_LENGTH))
  .refine(vars => Object.keys(vars).length <= ENVIRONMENT_LIMITS.MAX_VARS, {
    message: `Maximum ${ENVIRONMENT_LIMITS.MAX_VARS} variables and secrets allowed`,
  });

export const environmentCommandsSchema = z
  .array(setupScriptSchema.min(1))
  .max(ENVIRONMENT_LIMITS.MAX_COMMANDS);

/** A change list can remove every stored secret and add a full set at once. */
export const environmentSecretChangesSchema = z
  .array(
    z.union([
      z.object({
        key: environmentKeySchema,
        value: z.string().max(ENVIRONMENT_LIMITS.MAX_SECRET_VALUE_LENGTH),
      }),
      z.object({ key: environmentKeySchema, delete: z.literal(true) }),
    ])
  )
  .max(2 * ENVIRONMENT_LIMITS.MAX_VARS);

export const environmentSandboxAllocationSchema = z.enum(SELECTABLE_SANDBOX_ALLOCATIONS).nullable();

export const environmentRequiredHostsSchema = z
  .array(egressDomainSchema)
  .max(ENVIRONMENT_SETUP_LIMITS.MAX_REQUIRED_HOSTS);

const githubRepositorySelectionSchema = z.object({
  platform: z.literal('github'),
  fullName: z.string().min(1).max(500),
});

const gitlabRepositorySelectionSchema = z.object({
  platform: z.literal('gitlab'),
  projectPath: z.string().min(1).max(500),
});

const bitbucketRepositorySelectionSchema = z.object({
  platform: z.literal('bitbucket'),
  fullName: z.string().min(1).max(500),
  workspaceUuid: z.uuid(),
  repositoryUuid: z.uuid(),
});

/** One repository selected by a caller. GitLab names a project path, not a clone URL. */
export const environmentRepositorySelectionSchema = z.discriminatedUnion('platform', [
  githubRepositorySelectionSchema,
  gitlabRepositorySelectionSchema,
  bitbucketRepositorySelectionSchema,
]);

export type EnvironmentRepositorySelection = z.infer<typeof environmentRepositorySelectionSchema>;

/**
 * A list-filter repository. Bitbucket selects by UUIDs, so `fullName` is optional
 * but keeps the same bounds as the selection schema when supplied.
 */
export const environmentRepositoryFilterSchema = z.discriminatedUnion('platform', [
  githubRepositorySelectionSchema,
  gitlabRepositorySelectionSchema,
  bitbucketRepositorySelectionSchema.extend({
    fullName: bitbucketRepositorySelectionSchema.shape.fullName.optional(),
  }),
]);

export type EnvironmentRepositoryFilter = z.infer<typeof environmentRepositoryFilterSchema>;

export const environmentRepositorySelectionListSchema = z
  .array(environmentRepositorySelectionSchema)
  .min(1)
  .max(ENVIRONMENT_LIMITS.MAX_REPOSITORIES);

export const createEnvironmentBodySchema = z
  .object({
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
  .and(environmentEgressPolicySchema);

export const updateEnvironmentBodySchema = z
  .object({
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
  .and(environmentEgressPolicySchema);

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

export const environmentSummarySchema = z.union([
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

export const environmentResponseSchema = z.union([
  z.object({ ...environmentResponseBaseSchema, ...environmentV1IdentitySchema }),
  z.object({ ...environmentResponseBaseSchema, ...environmentV2IdentitySchema }),
]);

export const environmentListResponseSchema = z.object({
  items: z.array(environmentSummarySchema),
});

export const createEnvironmentResponseSchema = z.object({ id: z.uuid() });

export const updateEnvironmentResponseSchema = z.object({
  success: z.boolean(),
  configurationRevision: z.number(),
});

/** A build request names the saved revision it was prepared from. */
export const requestEnvironmentBuildBodySchema = z.object({
  expectedRevision: z.number().int().positive(),
});

export const environmentBuildLogsQuerySchema = z.object({
  cursor: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
});

// Profiles

export const profileNameSchema = z.string().min(1).max(MAX_PROFILE_NAME_LENGTH);
export const profileDescriptionSchema = z.string().max(MAX_PROFILE_DESCRIPTION_LENGTH);

export const profileVarInputSchema = z.object({
  key: z.string().min(1).max(ENVIRONMENT_LIMITS.MAX_KEY_LENGTH),
  value: z.string().max(ENVIRONMENT_LIMITS.MAX_SECRET_VALUE_LENGTH),
  isSecret: z.boolean(),
  networkSecret: networkSecretPolicySchema.optional(),
});

/**
 * The service drops whitespace-only rows before applying the cap; the schema uses the same filter.
 * The raw array is still bounded so blank rows cannot pad it without limit: at most one full set
 * of blank rows may accompany the writable commands.
 */
export const profileCommandsInputSchema = z
  .array(z.string().max(MAX_PROFILE_COMMAND_LENGTH))
  .max(MAX_PROFILE_COMMANDS * 2)
  .refine(
    commands => {
      const writableCount = filterWritableCommands(commands).length;
      return (
        writableCount <= MAX_PROFILE_COMMANDS &&
        commands.length - writableCount <= MAX_PROFILE_COMMANDS
      );
    },
    { message: `Profiles are limited to ${MAX_PROFILE_COMMANDS} setup commands` }
  );

export const createProfileBodySchema = z.object({
  name: profileNameSchema,
  description: profileDescriptionSchema.optional(),
  vars: z.array(profileVarInputSchema).max(MAX_PROFILE_VARS).optional(),
  commands: profileCommandsInputSchema.optional(),
  setAsDefault: z.boolean().optional(),
});

export const updateProfileBodySchema = z.object({
  name: profileNameSchema.optional(),
  description: profileDescriptionSchema.optional(),
});

export const profileListResponseSchema = z.object({ items: z.array(profileSummarySchema) });

export const successResponseSchema = z.object({ success: z.boolean() });
export const createProfileResponseSchema = z.object({ id: z.uuid() });
