import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { createTRPCRouter, baseProcedure } from '@kilocode/web-shared/lib/trpc/init';
import { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { networkSecretPolicySchema } from '@kilocode/worker-utils/network-secrets';
import * as profileService from '@kilocode/cloud-agent-profile';
import * as profileVarsService from '@kilocode/cloud-agent-profile';
import * as profileCommandsService from '@kilocode/cloud-agent-profile';
import * as profileMcpService from '@kilocode/cloud-agent-profile';
import * as profileSkillsService from '@kilocode/cloud-agent-profile';
import * as profileAgentsService from '@kilocode/cloud-agent-profile';
import * as profileKiloCommandsService from '@kilocode/cloud-agent-profile';
import * as profileInstructionsService from '@kilocode/cloud-agent-profile';
import * as repoBindingService from '@kilocode/cloud-agent-profile';
import * as profileImportService from '@kilocode/cloud-agent-profile';
import {
  IMPORT_CATEGORIES,
  parseLocalConfigArchive,
  isImportEncodedWithinLimit,
  MAX_IMPORT_ARCHIVE_ENTRIES,
  MAX_IMPORT_ENCODED_LENGTH,
  selectImportItems,
} from '@kilocode/cloud-agent-profile/import';
import { AgentConfigSchema } from '@kilocode/db/schema-types';
import type { ProfileOwner } from '@kilocode/cloud-agent-profile';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { AGENT_ENV_VARS_PUBLIC_KEY } from '@kilocode/web-shared/lib/config.server';
import {
  getPostgresErrorCode,
  getUniqueViolationConstraint,
  isProfileNameUniqueConstraint,
  isUniqueViolation,
} from '@/lib/db-errors';

/**
 * Mutating anything on an organization-owned profile — its content, its MCP
 * servers, its default flag, or the profile itself — is reserved for
 * organization owners and admins. Plain members keep read access through
 * `list`, `listCombined`, and `get`.
 */
async function ensureOrganizationManageAccess(
  ctx: Parameters<typeof ensureOrganizationAccess>[0],
  organizationId: string
): Promise<void> {
  await ensureOrganizationAccess(ctx, organizationId, ORGANIZATION_MANAGE_ROLES);
}

// Input schemas
const ProfileIdSchema = z.object({
  profileId: z.uuid(),
});

const ProfileNameSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
});

const VarSchema = z.object({
  key: z.string().min(1).max(256),
  value: z.string().max(10000),
  isSecret: z.boolean(),
  networkSecret: networkSecretPolicySchema.optional(),
});

// The service drops whitespace-only rows before it writes and then applies the
// cap to what is left, so a stored list can always be re-sent unchanged. The
// schema counts that same list: the outer bound leaves room for the stored rows
// an older write could leave behind (at most the cap) plus the one row an edit
// appends, and the list cap is then checked on what would survive the drop.
const CommandsSchema = z.object({
  commands: z
    .array(z.string().max(profileCommandsService.MAX_PROFILE_COMMAND_LENGTH))
    .max(profileCommandsService.MAX_PROFILE_COMMANDS + 1)
    .refine(
      commands =>
        commands.filter(command => command.trim().length > 0).length <=
        profileCommandsService.MAX_PROFILE_COMMANDS,
      {
        message: `Profiles are limited to ${profileCommandsService.MAX_PROFILE_COMMANDS} setup commands`,
      }
    ),
});

// Owner type schema
const ProfileOwnerTypeSchema = z.enum(['organization', 'user']);

// Output schemas
const ProfileSummarySchema = z.object({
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

const ProfileSummaryWithOwnerSchema = ProfileSummarySchema.extend({
  ownerType: ProfileOwnerTypeSchema,
});

const ProfileVarResponseSchema = z.object({
  delivery: z.enum(['env', 'network']).optional(),
  allowedHosts: z.array(z.string()).nullable().optional(),
  locations: z.array(z.string()).nullable().optional(),
  key: z.string(),
  value: z.string(),
  isSecret: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const ProfileCommandResponseSchema = z.object({
  sequence: z.number(),
  command: z.string(),
});

const McpServerLocalConfigSchema = z.object({
  command: z.array(z.string()),
  environment: z.record(z.string(), z.string()).optional(),
});

const McpServerRemoteConfigSchema = z.object({
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
});

const ProfileMcpServerResponseSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  type: z.enum(['local', 'remote']),
  enabled: z.boolean(),
  timeout: z.number().nullable(),
  /** env/header values are always the masked placeholder on GET responses. */
  config: z.union([McpServerLocalConfigSchema, McpServerRemoteConfigSchema]),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const ProfileSkillResponseSchema = z.object({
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
});

const ProfileAgentResponseSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  name: z.string(),
  config: AgentConfigSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

const ProfileKiloCommandResponseSchema = z.object({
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
});

const ProfileInstructionResponseSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  content: z.string(),
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const ProfileResponseSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  isDefault: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUsedAt: z.iso.datetime().nullable(),
  vars: z.array(ProfileVarResponseSchema),
  commands: z.array(ProfileCommandResponseSchema),
  mcpServers: z.array(ProfileMcpServerResponseSchema),
  skills: z.array(ProfileSkillResponseSchema),
  agents: z.array(ProfileAgentResponseSchema),
  kiloCommands: z.array(ProfileKiloCommandResponseSchema),
  instructions: z.array(ProfileInstructionResponseSchema),
});

const ImportFieldChangeSchema = z.object({
  field: z.string(),
  before: z.unknown(),
  after: z.unknown(),
});

const PreviewAgentSchema = z.object({
  slug: z.string(),
  name: z.string(),
  config: AgentConfigSchema,
});

const PreviewKiloCommandSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  template: z.string(),
  agent: z.string().nullable(),
  model: z.string().nullable(),
  subtask: z.boolean(),
  enabled: z.boolean(),
});

const PreviewSkillSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  rawMarkdown: z.string(),
  files: z.record(z.string(), z.string()),
  enabled: z.boolean(),
  sourceType: z.enum(['marketplace', 'custom', 'skills-sh']),
  sourceUrl: z.string().nullable(),
});

const PreviewInstructionSchema = z.object({
  name: z.string(),
  content: z.string(),
  enabled: z.boolean(),
});

const ImportIssueSchema = z.object({
  severity: z.enum(['error', 'warning']),
  code: z.string(),
  category: z.string(),
  path: z.string().nullable(),
  field: z.string().nullable(),
  message: z.string(),
});

function importCategoryPreviewSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    added: z.array(z.object({ id: z.string(), item })),
    changed: z.array(
      z.object({
        id: z.string(),
        before: item,
        after: item,
        changes: z.array(ImportFieldChangeSchema),
      })
    ),
  });
}

const ConfigImportPreviewSchema = z.object({
  agents: importCategoryPreviewSchema(PreviewAgentSchema),
  commands: importCategoryPreviewSchema(PreviewKiloCommandSchema),
  skills: importCategoryPreviewSchema(PreviewSkillSchema),
  instructions: importCategoryPreviewSchema(PreviewInstructionSchema),
  issues: z.array(ImportIssueSchema),
});

const importSelectionIdsSchema = z
  .array(z.string().min(1).max(200))
  .max(MAX_IMPORT_ARCHIVE_ENTRIES);

const ImportSelectionSchema = z.object({
  agents: importSelectionIdsSchema,
  commands: importSelectionIdsSchema,
  skills: importSelectionIdsSchema,
  instructions: importSelectionIdsSchema,
});

/**
 * Helper to determine owner from input.
 * If organizationId is provided, returns org owner; otherwise returns user owner.
 */
function getOwner(organizationId: string | undefined, userId: string): ProfileOwner {
  if (organizationId) {
    return { type: 'organization', id: organizationId };
  }
  return { type: 'user', id: userId };
}

/**
 * Decode the base64 archive supplied by the client. The encoded-length budget
 * is enforced on the raw string before any base64 decoding or archive work, so
 * an over-budget request never allocates the decoded payload.
 */
function decodeImportArchive(encoded: string): Uint8Array {
  if (!isImportEncodedWithinLimit(encoded)) {
    throw new TRPCError({
      code: 'PAYLOAD_TOO_LARGE',
      message: `Import archive exceeds ${MAX_IMPORT_ENCODED_LENGTH} encoded bytes`,
    });
  }
  return new Uint8Array(Buffer.from(encoded, 'base64'));
}

/**
 * The agent env vars public key, base64-encoded. Empty string when not
 * configured — the package helpers throw a clear error if encryption is
 * attempted in that case, matching the pre-refactor behavior.
 */
const publicKey = AGENT_ENV_VARS_PUBLIC_KEY ?? '';

/**
 * Agent Environment Profiles Router
 *
 * Supports both user-owned and organization-owned profiles.
 * When organizationId is provided, operates on org profiles (requires org membership).
 * When organizationId is omitted, operates on user's personal profiles.
 */
export const agentProfilesRouter = createTRPCRouter({
  /**
   * List all profiles for the current user or organization.
   */
  list: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesRead })
    .input(z.object({ organizationId: z.uuid().optional() }))
    .output(z.array(ProfileSummarySchema))
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return profileService.listProfiles(db, owner);
    }),

  /**
   * List both org and personal profiles when in org context.
   * Returns profiles grouped by owner type with effective default resolution.
   * Personal default takes precedence over org default.
   */
  listCombined: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesRead })
    .input(z.object({ organizationId: z.uuid() }))
    .output(
      z.object({
        orgProfiles: z.array(ProfileSummaryWithOwnerSchema),
        personalProfiles: z.array(ProfileSummaryWithOwnerSchema),
        effectiveDefaultId: z.uuid().nullable(),
      })
    )
    .query(async ({ ctx, input }) => {
      await ensureOrganizationAccess(ctx, input.organizationId);

      // An organization-delegated credential reads only its organization's
      // collection: the personal collection is another tenant's data.
      const organizationDelegated =
        ctx.signedOrganizationId !== undefined || ctx.utsSignedOrganizationId !== undefined;
      const [orgProfiles, personalProfiles] = await Promise.all([
        profileService.listProfiles(db, { type: 'organization', id: input.organizationId }),
        organizationDelegated
          ? []
          : profileService.listProfiles(db, { type: 'user', id: ctx.user.id }),
      ]);

      const effectiveDefault =
        personalProfiles.find(p => p.isDefault) ?? orgProfiles.find(p => p.isDefault);

      return {
        orgProfiles: orgProfiles.map(p => ({ ...p, ownerType: 'organization' as const })),
        personalProfiles: personalProfiles.map(p => ({ ...p, ownerType: 'user' as const })),
        effectiveDefaultId: effectiveDefault?.id ?? null,
      };
    }),

  /**
   * Get a single profile by ID.
   */
  get: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesRead })
    .input(ProfileIdSchema.extend({ organizationId: z.uuid().optional() }))
    .output(ProfileResponseSchema)
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return profileService.getProfile(db, input.profileId, owner);
    }),

  /**
   * Get a single profile's metadata and collection counts.
   *
   * The profile editor's Overview renders metadata and six counts, so it reads
   * this rather than `get`: a profile may carry every skill's markdown and
   * companion files, and transferring those to render counts alone spends the
   * client's request budget on bytes the screen never reads.
   */
  overview: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesRead })
    .input(ProfileIdSchema.extend({ organizationId: z.uuid().optional() }))
    .output(ProfileSummarySchema)
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return profileService.getProfileOverview(db, input.profileId, owner);
    }),

  /**
   * List a single profile's agents.
   *
   * The session's role picker maps custom modes from these agents, so it reads
   * this rather than `get`: the rest of the profile (every skill's markdown and
   * companion files) is not part of that decision.
   */
  agents: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesRead })
    .input(ProfileIdSchema.extend({ organizationId: z.uuid().optional() }))
    .output(z.array(ProfileAgentResponseSchema))
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return profileAgentsService.getProfileAgents(db, input.profileId, owner);
    }),

  /**
   * List a single profile's environment variables, secret values masked.
   *
   * Every profile-editor section screen renders one collection. It reads its
   * own collection here rather than `get`, so a row outside a contract in a
   * collection the screen never renders cannot take the whole screen down.
   */
  vars: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesRead })
    .input(ProfileIdSchema.extend({ organizationId: z.uuid().optional() }))
    .output(z.array(ProfileVarResponseSchema))
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return profileVarsService.listVars(db, input.profileId, owner);
    }),

  /** A single profile's setup commands, in sequence order. See `vars`. */
  commands: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesRead })
    .input(ProfileIdSchema.extend({ organizationId: z.uuid().optional() }))
    .output(z.array(ProfileCommandResponseSchema))
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return profileCommandsService.listCommands(db, input.profileId, owner);
    }),

  /** A single profile's MCP servers, env/header values masked. See `vars`. */
  mcpServers: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesRead })
    .input(ProfileIdSchema.extend({ organizationId: z.uuid().optional() }))
    .output(z.array(ProfileMcpServerResponseSchema))
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return profileMcpService.getProfileMcpServers(db, input.profileId, owner);
    }),

  /** A single profile's skills. See `vars`. */
  skills: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesRead })
    .input(ProfileIdSchema.extend({ organizationId: z.uuid().optional() }))
    .output(z.array(ProfileSkillResponseSchema))
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return profileSkillsService.getProfileSkills(db, input.profileId, owner);
    }),

  /** A single profile's slash commands, in display order. See `vars`. */
  kiloCommands: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesRead })
    .input(ProfileIdSchema.extend({ organizationId: z.uuid().optional() }))
    .output(z.array(ProfileKiloCommandResponseSchema))
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return profileKiloCommandsService.getProfileKiloCommands(db, input.profileId, owner);
    }),

  /**
   * Returns the profile's instruction (rules) files: name, content, and the
   * enabled flag, ordered by name. See `vars`.
   *
   * The Instructions screen renders these rows and nothing else the profile
   * carries, so it reads this rather than `get`, which ships every collection.
   */
  instructions: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesRead })
    .input(ProfileIdSchema.extend({ organizationId: z.uuid().optional() }))
    .output(z.array(ProfileInstructionResponseSchema))
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return profileInstructionsService.getProfileInstructions(db, input.profileId, owner);
    }),

  /**
   * Create a new profile.
   *
   * A caller may create the profile together with its content in one call: the
   * variables, the setup commands, and the default flag are written in the same
   * transaction as the profile row, so a rejected payload stores nothing.
   *
   * The service refuses a create past `MAX_OWNER_PROFILES` with
   * `PRECONDITION_FAILED`, whose sentence the dialog shows as the reason.
   */
  create: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileNameSchema.extend({
        organizationId: z.uuid().optional(),
        vars: z.array(VarSchema).max(profileVarsService.MAX_PROFILE_VARS).optional(),
        commands: CommandsSchema.shape.commands.optional(),
        setAsDefault: z.boolean().optional(),
      })
    )
    .output(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      try {
        return await profileService.createProfileWithContent(
          db,
          publicKey,
          owner,
          ctx.user.id,
          input
        );
      } catch (error) {
        // Separates a per-owner profile name clash from every other constraint
        // a create can trip. Only `UQ_agent_env_profiles_org_name` and
        // `UQ_agent_env_profiles_user_name` earn the duplicate-name sentence the
        // dialog shows as its inline error. Every other 23505 on this path keeps
        // a CONFLICT code with a truthful sentence, so the client shows a
        // readable answer instead of an internal error. A 23505 that carries no
        // constraint name takes the same fallback, because the name is unknown.
        const constraint = getUniqueViolationConstraint(error);
        if (isProfileNameUniqueConstraint(constraint)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'A profile with this name already exists',
          });
        }
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'A profile could not be created. Try again.',
          });
        }
        throw error;
      }
    }),

  /**
   * Update profile metadata (name, description).
   */
  update: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        name: z.string().min(1).max(100).optional(),
        description: z.string().max(500).optional(),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileService.updateProfile(db, input.profileId, owner, {
        name: input.name,
        description: input.description,
      });
      return { success: true };
    }),

  /**
   * Delete a profile.
   * Returns an error if the profile is referenced by webhook triggers.
   */
  delete: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(ProfileIdSchema.extend({ organizationId: z.uuid().optional() }))
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const owner = getOwner(input.organizationId, ctx.user.id);
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      try {
        await profileService.deleteProfile(db, input.profileId, owner);
        return { success: true };
      } catch (error) {
        // The profile FK is `ON DELETE RESTRICT`, and Drizzle wraps the driver
        // error, so read the wrapped SQLSTATE: PostgreSQL raises 23001
        // (restrict_violation) for RESTRICT and 23503 for NO ACTION.
        const sqlState = getPostgresErrorCode(error);
        if (sqlState === '23001' || sqlState === '23503') {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message:
              'Cannot delete profile: it is referenced by one or more webhook triggers. Remove the profile from those triggers first.',
          });
        }
        throw error;
      }
    }),

  /**
   * Set a profile as the default for the user/org.
   */
  setAsDefault: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(ProfileIdSchema.extend({ organizationId: z.uuid().optional() }))
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileService.setDefaultProfile(db, input.profileId, owner);
      return { success: true };
    }),

  /**
   * Clear the default status from a profile.
   */
  clearDefault: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(ProfileIdSchema.extend({ organizationId: z.uuid().optional() }))
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileService.clearDefaultProfile(db, input.profileId, owner);
      return { success: true };
    }),

  /**
   * Set or update an environment variable.
   * If isSecret is true, the value is encrypted before storage.
   */
  setVar: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
      }).merge(VarSchema)
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileVarsService.setVar(
        db,
        publicKey,
        input.profileId,
        input.key,
        input.value,
        input.isSecret,
        owner,
        input.networkSecret
      );
      return { success: true };
    }),

  /**
   * Delete an environment variable.
   */
  deleteVar: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        key: z.string().min(1).max(256),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileVarsService.deleteVar(db, input.profileId, input.key, owner);
      return { success: true };
    }),

  /**
   * Set commands for a profile (replaces all existing commands).
   */
  setCommands: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
      }).merge(CommandsSchema)
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileCommandsService.setCommands(db, input.profileId, input.commands, owner);
      return { success: true };
    }),

  /**
   * Bind an environment profile to a repository.
   */
  bindToRepo: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      z.object({
        organizationId: z.uuid().optional(),
        profileId: z.uuid(),
        repoFullName: z.string().min(1).max(500),
        platform: z.enum(['github', 'gitlab']).default('github'),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await repoBindingService.bindProfileToRepo(
        db,
        owner,
        input.repoFullName,
        input.platform,
        input.profileId
      );
    }),

  /**
   * Remove the profile binding for a repository.
   */
  unbindRepo: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      z.object({
        organizationId: z.uuid().optional(),
        repoFullName: z.string().min(1).max(500),
        platform: z.enum(['github', 'gitlab']).default('github'),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await repoBindingService.unbindRepo(db, owner, input.repoFullName, input.platform);
    }),

  /**
   * List all repo-profile bindings for the current user or organization.
   */
  listRepoBindings: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesRead })
    .input(
      z.object({
        organizationId: z.uuid().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return repoBindingService.listBindings(db, owner);
    }),

  // ============ MCP SERVERS ============

  /**
   * Create an MCP server on a profile from a CLI-native input (local or remote).
   * Each env/header value is encrypted at-rest with the agent env vars public key
   * and stored inline in the server's config jsonb.
   */
  createMcp: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        server: profileMcpService.mcpServerFullInputSchema,
      })
    )
    .output(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      try {
        return await profileMcpService.createMcpServer(
          db,
          publicKey,
          input.profileId,
          input.server,
          owner
        );
      } catch (error) {
        // The per-profile name unique index: the mobile sheet turns CONFLICT
        // into its inline duplicate-name message.
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'An MCP server with this name already exists in this profile',
          });
        }
        throw error;
      }
    }),

  /**
   * Update an MCP server (replaces its config). Env/header values in the
   * input are plaintext; they are encrypted before write.
   */
  updateMcp: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        mcpServerId: z.uuid(),
        server: profileMcpService.mcpServerFullInputSchema,
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      try {
        await profileMcpService.updateMcpServer(
          db,
          publicKey,
          input.profileId,
          input.mcpServerId,
          input.server,
          owner
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'An MCP server with this name already exists in this profile',
          });
        }
        throw error;
      }
      return { success: true };
    }),

  /**
   * Delete an MCP server.
   */
  deleteMcp: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        mcpServerId: z.uuid(),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileMcpService.deleteMcpServer(db, input.profileId, input.mcpServerId, owner);
      return { success: true };
    }),

  /**
   * Toggle an MCP server's enabled flag.
   */
  setMcpEnabled: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        mcpServerId: z.uuid(),
        enabled: z.boolean(),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileMcpService.setMcpEnabled(
        db,
        input.profileId,
        input.mcpServerId,
        input.enabled,
        owner
      );
      return { success: true };
    }),

  // ============ SKILLS ============

  /**
   * Create a custom skill by pasting SKILL.md directly (optionally with
   * companion files extracted from an uploaded archive by the client).
   */
  createCustomSkill: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
      }).merge(profileSkillsService.skillCustomInputSchema)
    )
    .output(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return profileSkillsService.createCustomSkill(
        db,
        input.profileId,
        {
          name: input.name,
          description: input.description,
          rawMarkdown: input.rawMarkdown,
          files: input.files,
          enabled: input.enabled,
        },
        owner
      );
    }),

  /**
   * Add a skills.sh reference by qualified `owner/repo@skill` or URL. The
   * reference is installed at container setup instead of storing content.
   */
  createSkillsShSkill: baseProcedure
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
      }).merge(profileSkillsService.skillsShInputSchema)
    )
    .output(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      try {
        return await profileSkillsService.createSkillsShSkill(
          db,
          input.profileId,
          { source: input.source, enabled: input.enabled },
          owner
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: `A skill named '${input.source.skill}' already exists in this profile`,
          });
        }
        throw error;
      }
    }),

  /**
   * Update a skill's fields (name, description, rawMarkdown, files, enabled).
   */
  updateSkill: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        skillId: z.uuid(),
      }).merge(profileSkillsService.skillUpdateInputSchema)
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileSkillsService.updateSkill(
        db,
        input.profileId,
        input.skillId,
        {
          name: input.name,
          description: input.description,
          rawMarkdown: input.rawMarkdown,
          files: input.files,
          enabled: input.enabled,
        },
        owner
      );
      return { success: true };
    }),

  /**
   * Delete a skill from a profile.
   */
  deleteSkill: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        skillId: z.uuid(),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileSkillsService.deleteSkill(db, input.profileId, input.skillId, owner);
      return { success: true };
    }),

  /**
   * Toggle a skill's enabled flag.
   */
  setSkillEnabled: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        skillId: z.uuid(),
        enabled: z.boolean(),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileSkillsService.setSkillEnabled(
        db,
        input.profileId,
        input.skillId,
        input.enabled,
        owner
      );
      return { success: true };
    }),

  // ============ AGENTS ============

  /**
   * Create an agent on a profile. The agent config is injected into
   * `KILO_CONFIG_CONTENT.agent.<slug>` at session preparation time.
   */
  createAgent: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
      }).merge(profileAgentsService.agentCreateInputSchema)
    )
    .output(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      try {
        return await profileAgentsService.createAgent(
          db,
          input.profileId,
          {
            slug: input.slug,
            name: input.name,
            config: input.config,
          },
          owner
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'An agent with this slug already exists in this profile',
          });
        }
        throw error;
      }
    }),

  /**
   * Update an agent's fields (slug, name, config).
   */
  updateAgent: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        agentId: z.uuid(),
      }).merge(profileAgentsService.agentUpdateInputSchema)
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      try {
        await profileAgentsService.updateAgent(
          db,
          input.profileId,
          input.agentId,
          {
            slug: input.slug,
            name: input.name,
            config: input.config,
          },
          owner
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'An agent with this slug already exists in this profile',
          });
        }
        throw error;
      }
      return { success: true };
    }),

  /**
   * Delete an agent from a profile.
   */
  deleteAgent: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        agentId: z.uuid(),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileAgentsService.deleteAgent(db, input.profileId, input.agentId, owner);
      return { success: true };
    }),

  // ============ KILO COMMANDS ============

  createKiloCommand: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
      }).merge(profileKiloCommandsService.kiloCommandCreateInputSchema)
    )
    .output(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      try {
        return await profileKiloCommandsService.createKiloCommand(
          db,
          input.profileId,
          {
            name: input.name,
            description: input.description,
            template: input.template,
            agent: input.agent,
            model: input.model,
            subtask: input.subtask,
          },
          owner
        );
      } catch (error) {
        // The per-profile name unique index: the clients turn CONFLICT into
        // their duplicate-name message instead of an opaque server error.
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'A command with this name already exists in this profile',
          });
        }
        throw error;
      }
    }),

  updateKiloCommand: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        commandId: z.uuid(),
      }).merge(profileKiloCommandsService.kiloCommandUpdateInputSchema)
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      try {
        await profileKiloCommandsService.updateKiloCommand(
          db,
          input.profileId,
          input.commandId,
          {
            name: input.name,
            description: input.description,
            template: input.template,
            agent: input.agent,
            model: input.model,
            subtask: input.subtask,
          },
          owner
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'A command with this name already exists in this profile',
          });
        }
        throw error;
      }
      return { success: true };
    }),

  deleteKiloCommand: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        commandId: z.uuid(),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileKiloCommandsService.deleteKiloCommand(
        db,
        input.profileId,
        input.commandId,
        owner
      );
      return { success: true };
    }),

  setKiloCommandEnabled: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        commandId: z.uuid(),
        enabled: z.boolean(),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileKiloCommandsService.setKiloCommandEnabled(
        db,
        input.profileId,
        input.commandId,
        input.enabled,
        owner
      );
      return { success: true };
    }),

  reorderKiloCommands: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        orderedIds: profileKiloCommandsService.kiloCommandReorderIdsSchema,
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileKiloCommandsService.reorderKiloCommands(
        db,
        input.profileId,
        input.orderedIds,
        owner
      );
      return { success: true };
    }),

  // ============ INSTRUCTIONS ============

  /**
   * Create an instruction file on a profile. Each enabled instruction is
   * materialized as `.kilocode/rules/<name>.md` at session preparation time.
   */
  createInstruction: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
      }).merge(profileInstructionsService.instructionCreateInputSchema)
    )
    .output(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      return profileInstructionsService.createInstruction(
        db,
        input.profileId,
        { name: input.name, content: input.content },
        owner
      );
    }),

  /**
   * Update an instruction's fields (name, content).
   */
  updateInstruction: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        instructionId: z.uuid(),
      }).merge(profileInstructionsService.instructionUpdateInputSchema)
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileInstructionsService.updateInstruction(
        db,
        input.profileId,
        input.instructionId,
        { name: input.name, content: input.content },
        owner
      );
      return { success: true };
    }),

  /**
   * Delete an instruction from a profile.
   */
  deleteInstruction: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        instructionId: z.uuid(),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileInstructionsService.deleteInstruction(
        db,
        input.profileId,
        input.instructionId,
        owner
      );
      return { success: true };
    }),

  /**
   * Toggle an instruction's enabled flag.
   */
  setInstructionEnabled: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        instructionId: z.uuid(),
        enabled: z.boolean(),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      await profileInstructionsService.setInstructionEnabled(
        db,
        input.profileId,
        input.instructionId,
        input.enabled,
        owner
      );
      return { success: true };
    }),

  // ============ CONFIG IMPORT ============

  /**
   * Decode and map an uploaded local config archive and diff it against the
   * profile's current contents. Writes nothing. The server owns the archive
   * decoding and validation; the client only supplies the raw base64 ZIP.
   */
  previewConfigImport: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        archive: z.string().min(1),
      })
    )
    .output(ConfigImportPreviewSchema)
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      const parsed = parseLocalConfigArchive(decodeImportArchive(input.archive));
      return profileImportService.buildImportPreview(db, input.profileId, parsed, owner);
    }),

  /**
   * Import the selected definitions from an uploaded archive. The server
   * re-parses the archive and rejects any selected identity it cannot import,
   * so apply cannot bypass the preview's validation.
   */
  applyConfigImport: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentProfilesWrite })
    .input(
      ProfileIdSchema.extend({
        organizationId: z.uuid().optional(),
        archive: z.string().min(1),
        selection: ImportSelectionSchema,
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (input.organizationId) {
        await ensureOrganizationManageAccess(ctx, input.organizationId);
      }
      const owner = getOwner(input.organizationId, ctx.user.id);
      if (IMPORT_CATEGORIES.every(category => input.selection[category].length === 0)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Select at least one definition to import',
        });
      }
      const parsed = parseLocalConfigArchive(decodeImportArchive(input.archive));
      const selected = selectImportItems(parsed.config, input.selection);
      if (!selected.ok) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Selected ${selected.category.slice(0, -1)} "${selected.id}" cannot be imported from this archive`,
        });
      }
      await profileImportService.applyImport(db, input.profileId, selected.config, owner);
      return { success: true };
    }),
});
