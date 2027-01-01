import type { WorkerDb } from '@kilocode/db';
import { listVarsForProfile } from './profile-vars-service';
import {
  agent_environment_profiles,
  agent_environment_profile_vars,
  agent_environment_profile_commands,
  agent_environment_profile_mcp_servers,
  agent_environment_profile_skills,
  agent_environment_profile_agents,
  agent_environment_profile_kilo_commands,
  agent_environment_profile_instructions,
  agent_environment_profile_repo_bindings,
  cli_sessions_v2,
  type AgentEnvironmentProfile,
} from '@kilocode/db/schema';
import { eq, and, or, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';
import { TRPCError } from '@trpc/server';
import type {
  ProfileDatabase,
  ProfileTransaction,
  ProfileOwner,
  ProfileMetadata,
  ProfileOverview,
  ProfileSummary,
  ProfileSelectorSummary,
  ProfileResponse,
  RepositoryPlatform,
} from './types';
import { buildBindingOwnerCondition } from './repo-binding-db';
import { canonicalRepoFullName } from './profile-resolution';
import {
  assertOwnerProfileLimit,
  buildOwnershipCondition,
  buildProfileCollectionCondition,
  lockProfileCreation,
  lockProfileOwnership,
  verifyProfileOwnership,
} from './profile-utils';
import { withProfileTransaction } from './database';
import { listMcpServersForProfile } from './profile-mcp-service';
import { listSkillsForProfile } from './profile-skills-service';
import { listAgentsForProfile } from './profile-agents-service';
import { listKiloCommandsForProfile } from './profile-kilo-commands-service';
import { listInstructionsForProfile } from './profile-instructions-service';

/**
 * Create a new environment profile.
 *
 * `createdByUserId` records the user who initiated the creation. For
 * user-owned profiles this matches `owner.id`; for org-owned profiles it
 * identifies the member who authored the shared profile.
 *
 * The owner's profile count and the insert are one unit under the owner's
 * creation lock, so parallel creates cannot take an owner past
 * `MAX_OWNER_PROFILES`. The limit guards creation alone: profiles an owner
 * already holds stay readable and editable.
 */
export async function createProfile(
  db: WorkerDb,
  owner: ProfileOwner,
  createdByUserId: string,
  name: string,
  description?: string
): Promise<{ id: string }> {
  return await db.transaction(async tx => ({
    id: await insertProfileRow(tx, owner, createdByUserId, name, description),
  }));
}

/**
 * Insert one profile under the owner's creation lock and inside the owner's
 * profile cap. Takes the caller's open transaction, so the lock, the cap check
 * and the insert are one unit and read one snapshot.
 */
export async function insertProfileRow(
  db: ProfileTransaction,
  owner: ProfileOwner,
  createdByUserId: string,
  name: string,
  description?: string,
  id?: string
): Promise<string> {
  await lockProfileCreation(db, owner);
  await assertOwnerProfileLimit(db, owner);

  const [profile] = await db
    .insert(agent_environment_profiles)
    .values({
      ...(id === undefined ? {} : { id }),
      owned_by_organization_id: owner.type === 'organization' ? owner.id : null,
      owned_by_user_id: owner.type === 'user' ? owner.id : null,
      created_by_user_id: createdByUserId,
      name,
      description: description ?? null,
    })
    .returning({ id: agent_environment_profiles.id });

  return profile.id;
}

/**
 * Update profile metadata (name, description).
 */
export async function updateProfile(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner,
  updates: { name?: string; description?: string }
): Promise<void> {
  const updateData: Partial<Pick<AgentEnvironmentProfile, 'name' | 'description'>> = {};
  if (updates.name !== undefined) {
    updateData.name = updates.name;
  }
  if (updates.description !== undefined) {
    updateData.description = updates.description;
  }

  if (Object.keys(updateData).length === 0) {
    const [profile] = await db
      .select({ id: agent_environment_profiles.id })
      .from(agent_environment_profiles)
      .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
      .limit(1);
    if (!profile) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Profile not found' });
    }
    return;
  }

  const updated = await db
    .update(agent_environment_profiles)
    .set(updateData)
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .returning({ id: agent_environment_profiles.id });
  if (updated.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Profile not found' });
  }
}

/**
 * Delete a profile and cascade to its profile child collections (vars,
 * commands, repository bindings, MCP servers, skills, agents, kilo commands,
 * and instructions). `cli_sessions_v2.profile_id` is set to NULL so session
 * history survives, while `cloud_agent_webhook_triggers.profile_id` uses
 * `ON DELETE RESTRICT`, so deletion fails (SQLSTATE 23001/23503) while
 * triggers still reference the profile.
 *
 * Ownership is verified inside the transaction. Callers authorize the
 * operation themselves: the web agent-profiles router enforces organization
 * manager access, and the v1 API `DELETE /v1/profiles/:id` handler requires
 * profile `manage` access.
 */
export async function deleteProfile(
  db: ProfileDatabase,
  profileId: string,
  owner: ProfileOwner
): Promise<void> {
  await withProfileTransaction(db, async tx => {
    await lockProfileOwnership(tx, profileId, owner);
    await tx.delete(agent_environment_profiles).where(eq(agent_environment_profiles.id, profileId));
  });
}

function profileCountCte(
  db: WorkerDb,
  name: string,
  table: PgTable,
  profileId: AnyPgColumn,
  owner: ProfileOwner,
  scopeProfileId?: string
) {
  const ownership = buildOwnershipCondition(owner);
  const cte = db.$with(name).as(
    db
      .select({
        profile_id: sql`${profileId}`.as('profile_id'),
        count: sql<number>`count(*)::int`.as('count'),
      })
      .from(table)
      .innerJoin(agent_environment_profiles, eq(profileId, agent_environment_profiles.id))
      .where(
        scopeProfileId === undefined
          ? ownership
          : and(ownership, eq(agent_environment_profiles.id, scopeProfileId))
      )
      .groupBy(profileId)
  );
  return {
    cte,
    profileId: sql`${sql.identifier(name)}.${sql.identifier('profile_id')}`,
    count: sql<number>`${sql.identifier(name)}.${sql.identifier('count')}`,
  };
}

const lastUsedAtForProfile = sql<
  string | Date | null
>`(select max(coalesce(${cli_sessions_v2}.${sql.identifier(cli_sessions_v2.last_activity_at.name)}, ${cli_sessions_v2}.${sql.identifier(cli_sessions_v2.created_at.name)})) from ${cli_sessions_v2} where ${cli_sessions_v2}.${sql.identifier(cli_sessions_v2.profile_id.name)} = ${agent_environment_profiles}.${sql.identifier(agent_environment_profiles.id.name)})`;

const profileMetadataSelection = {
  id: agent_environment_profiles.id,
  name: agent_environment_profiles.name,
  description: agent_environment_profiles.description,
  isDefault: agent_environment_profiles.is_default,
  createdAt: agent_environment_profiles.created_at,
  updatedAt: agent_environment_profiles.updated_at,
};

function createProfileSummaryCounts(db: WorkerDb, owner: ProfileOwner, scopeProfileId?: string) {
  return {
    varCounts: profileCountCte(
      db,
      'profile_var_counts',
      agent_environment_profile_vars,
      agent_environment_profile_vars.profile_id,
      owner,
      scopeProfileId
    ),
    commandCounts: profileCountCte(
      db,
      'profile_command_counts',
      agent_environment_profile_commands,
      agent_environment_profile_commands.profile_id,
      owner,
      scopeProfileId
    ),
    mcpServerCounts: profileCountCte(
      db,
      'profile_mcp_server_counts',
      agent_environment_profile_mcp_servers,
      agent_environment_profile_mcp_servers.profile_id,
      owner,
      scopeProfileId
    ),
    skillCounts: profileCountCte(
      db,
      'profile_skill_counts',
      agent_environment_profile_skills,
      agent_environment_profile_skills.profile_id,
      owner,
      scopeProfileId
    ),
    agentCounts: profileCountCte(
      db,
      'profile_agent_counts',
      agent_environment_profile_agents,
      agent_environment_profile_agents.profile_id,
      owner,
      scopeProfileId
    ),
    kiloCommandCounts: profileCountCte(
      db,
      'profile_kilo_command_counts',
      agent_environment_profile_kilo_commands,
      agent_environment_profile_kilo_commands.profile_id,
      owner,
      scopeProfileId
    ),
    instructionCounts: profileCountCte(
      db,
      'profile_instruction_counts',
      agent_environment_profile_instructions,
      agent_environment_profile_instructions.profile_id,
      owner,
      scopeProfileId
    ),
  };
}

function profileSummaryCountSelection(counts: ReturnType<typeof createProfileSummaryCounts>) {
  return {
    varCount: sql<number>`coalesce(${counts.varCounts.count}, 0)`,
    commandCount: sql<number>`coalesce(${counts.commandCounts.count}, 0)`,
    mcpServerCount: sql<number>`coalesce(${counts.mcpServerCounts.count}, 0)`,
    skillCount: sql<number>`coalesce(${counts.skillCounts.count}, 0)`,
    agentCount: sql<number>`coalesce(${counts.agentCounts.count}, 0)`,
    kiloCommandCount: sql<number>`coalesce(${counts.kiloCommandCounts.count}, 0)`,
    instructionCount: sql<number>`coalesce(${counts.instructionCounts.count}, 0)`,
  };
}

type ProfileSelectorSummaryRow = {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  varCount: number | string;
  commandCount: number | string;
};

function toProfileSelectorSummary(profile: ProfileSelectorSummaryRow): ProfileSelectorSummary {
  return {
    id: profile.id,
    name: profile.name,
    description: profile.description,
    isDefault: profile.isDefault,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    varCount: Number(profile.varCount),
    commandCount: Number(profile.commandCount),
  };
}

type ProfileSummaryRow = {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  varCount: number | string;
  commandCount: number | string;
  mcpServerCount: number | string;
  skillCount: number | string;
  agentCount: number | string;
  kiloCommandCount: number | string;
  instructionCount: number | string;
};

/** Map one summary row, preserving exact keys and numeric count types. */
function toProfileSummary(profile: ProfileSummaryRow): ProfileSummary {
  return {
    id: profile.id,
    name: profile.name,
    description: profile.description,
    isDefault: profile.isDefault,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    varCount: Number(profile.varCount),
    commandCount: Number(profile.commandCount),
    mcpServerCount: Number(profile.mcpServerCount),
    skillCount: Number(profile.skillCount),
    agentCount: Number(profile.agentCount),
    kiloCommandCount: Number(profile.kiloCommandCount),
    instructionCount: Number(profile.instructionCount),
  };
}

type ProfileOverviewRow = ProfileSummaryRow & { lastUsedAt: string | Date | null };

/** Map one overview row, folding usage metadata into the single query result. */
function toProfileOverview(profile: ProfileOverviewRow): ProfileOverview {
  return {
    ...toProfileSummary(profile),
    lastUsedAt: profile.lastUsedAt ? new Date(profile.lastUsedAt).toISOString() : null,
  };
}

/**
 * List an owner's profile metadata without counting child collections.
 *
 * Callers that render only id, name, description and default flags use this
 * instead of {@link listProfiles} to avoid the child-table count queries.
 */
export async function listProfileMetadata(
  db: WorkerDb,
  owner: ProfileOwner
): Promise<ProfileMetadata[]> {
  return await db
    .select({
      id: agent_environment_profiles.id,
      name: agent_environment_profiles.name,
      description: agent_environment_profiles.description,
      isDefault: agent_environment_profiles.is_default,
      createdAt: agent_environment_profiles.created_at,
      updatedAt: agent_environment_profiles.updated_at,
    })
    .from(agent_environment_profiles)
    .where(buildOwnershipCondition(owner))
    .orderBy(agent_environment_profiles.name);
}

/**
 * List an owner's profiles with only the counts the profile selector renders.
 */
export async function listProfileSelectorSummaries(
  db: WorkerDb,
  owner: ProfileOwner
): Promise<ProfileSelectorSummary[]> {
  const varCounts = profileCountCte(
    db,
    'profile_var_counts',
    agent_environment_profile_vars,
    agent_environment_profile_vars.profile_id,
    owner
  );
  const commandCounts = profileCountCte(
    db,
    'profile_command_counts',
    agent_environment_profile_commands,
    agent_environment_profile_commands.profile_id,
    owner
  );

  const profiles = await db
    .with(varCounts.cte, commandCounts.cte)
    .select({
      ...profileMetadataSelection,
      varCount: sql<number>`coalesce(${varCounts.count}, 0)`,
      commandCount: sql<number>`coalesce(${commandCounts.count}, 0)`,
    })
    .from(agent_environment_profiles)
    .leftJoin(varCounts.cte, sql`${varCounts.profileId} = ${agent_environment_profiles.id}`)
    .leftJoin(commandCounts.cte, sql`${commandCounts.profileId} = ${agent_environment_profiles.id}`)
    .where(buildOwnershipCondition(owner))
    .orderBy(agent_environment_profiles.name);

  return profiles.map(toProfileSelectorSummary);
}

/**
 * List all profiles for an owner with summary info.
 */
export async function listProfiles(db: WorkerDb, owner: ProfileOwner): Promise<ProfileSummary[]> {
  const counts = createProfileSummaryCounts(db, owner);
  const profiles = await db
    .with(
      counts.varCounts.cte,
      counts.commandCounts.cte,
      counts.mcpServerCounts.cte,
      counts.skillCounts.cte,
      counts.agentCounts.cte,
      counts.kiloCommandCounts.cte,
      counts.instructionCounts.cte
    )
    .select({
      ...profileMetadataSelection,
      ...profileSummaryCountSelection(counts),
    })
    .from(agent_environment_profiles)
    .leftJoin(
      counts.varCounts.cte,
      sql`${counts.varCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .leftJoin(
      counts.commandCounts.cte,
      sql`${counts.commandCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .leftJoin(
      counts.mcpServerCounts.cte,
      sql`${counts.mcpServerCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .leftJoin(
      counts.skillCounts.cte,
      sql`${counts.skillCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .leftJoin(
      counts.agentCounts.cte,
      sql`${counts.agentCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .leftJoin(
      counts.kiloCommandCounts.cte,
      sql`${counts.kiloCommandCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .leftJoin(
      counts.instructionCounts.cte,
      sql`${counts.instructionCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .where(buildOwnershipCondition(owner))
    .orderBy(agent_environment_profiles.name);

  return profiles.map(toProfileSummary);
}

/**
 * One profile's metadata and collection counts.
 *
 * The profile editor's Overview renders metadata and six counts and nothing
 * else, so it reads this instead of {@link getProfile}: a profile may carry
 * every skill's markdown and companion files (bounded per profile by the skill
 * caps), and transferring all of it to render counts alone spends the client's
 * request budget on bytes the screen never uses.
 */
export async function getProfileOverview(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner
): Promise<ProfileOverview> {
  const counts = createProfileSummaryCounts(db, owner, profileId);
  const [profile] = await db
    .with(
      counts.varCounts.cte,
      counts.commandCounts.cte,
      counts.mcpServerCounts.cte,
      counts.skillCounts.cte,
      counts.agentCounts.cte,
      counts.kiloCommandCounts.cte,
      counts.instructionCounts.cte
    )
    .select({
      ...profileMetadataSelection,
      ...profileSummaryCountSelection(counts),
      lastUsedAt: lastUsedAtForProfile,
    })
    .from(agent_environment_profiles)
    .leftJoin(
      counts.varCounts.cte,
      sql`${counts.varCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .leftJoin(
      counts.commandCounts.cte,
      sql`${counts.commandCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .leftJoin(
      counts.mcpServerCounts.cte,
      sql`${counts.mcpServerCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .leftJoin(
      counts.skillCounts.cte,
      sql`${counts.skillCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .leftJoin(
      counts.agentCounts.cte,
      sql`${counts.agentCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .leftJoin(
      counts.kiloCommandCounts.cte,
      sql`${counts.kiloCommandCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .leftJoin(
      counts.instructionCounts.cte,
      sql`${counts.instructionCounts.profileId} = ${agent_environment_profiles.id}`
    )
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .limit(1);

  if (!profile) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
  }

  return toProfileOverview(profile);
}

/**
 * Get a single profile with all of its collections.
 *
 * Ownership and usage metadata are read together from the owner-filtered
 * profile row before the collection reads start, so a missing or unowned
 * profile resolves to NOT_FOUND without loading any child table. Each
 * collection read is still constrained by the requested profile and owner so
 * an ownership change between statements cannot expose another owner's rows.
 * Secret values are masked.
 */
export async function getProfile(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner
): Promise<ProfileResponse> {
  const [profile] = await db
    .select({
      id: agent_environment_profiles.id,
      name: agent_environment_profiles.name,
      description: agent_environment_profiles.description,
      isDefault: agent_environment_profiles.is_default,
      createdAt: agent_environment_profiles.created_at,
      updatedAt: agent_environment_profiles.updated_at,
      lastUsedAt: lastUsedAtForProfile,
    })
    .from(agent_environment_profiles)
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .limit(1);

  if (!profile) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
  }

  const [vars, commands, mcpServers, skills, agents, kiloCommands, instructions] =
    await Promise.all([
      listVarsForProfile(db, profileId, owner),
      db
        .select({
          sequence: agent_environment_profile_commands.sequence,
          command: agent_environment_profile_commands.command,
        })
        .from(agent_environment_profile_commands)
        .where(
          buildProfileCollectionCondition(
            agent_environment_profile_commands.profile_id,
            profileId,
            owner
          )
        )
        .orderBy(agent_environment_profile_commands.sequence),
      listMcpServersForProfile(db, profileId, owner),
      listSkillsForProfile(db, profileId, owner),
      listAgentsForProfile(db, profileId, owner),
      listKiloCommandsForProfile(db, profileId, owner),
      listInstructionsForProfile(db, profileId, owner),
    ]);

  return {
    id: profile.id,
    name: profile.name,
    description: profile.description,
    isDefault: profile.isDefault,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    lastUsedAt: profile.lastUsedAt ? new Date(profile.lastUsedAt).toISOString() : null,
    vars,
    commands,
    mcpServers,
    skills,
    agents,
    kiloCommands,
    instructions,
  };
}

/**
 * Make one profile the owner's default: clear whichever profile holds the flag
 * for that owner, then set this one.
 *
 * Takes the caller's open transaction, so the clear and the set-true commit or
 * roll back together: a clear that ran on its own would leave the owner with no
 * default when the set-true finds no profile. The set-true update asserts one
 * affected row, so a bad id throws and the rollback leaves the owner's default
 * untouched, instead of silently holding no default.
 *
 * Both statements are owner-scoped, so the pair moves the flag only between
 * profiles the owner holds. Callers still authorize the profile themselves.
 */
export async function applyDefaultProfile(
  db: ProfileTransaction,
  profileId: string,
  owner: ProfileOwner
): Promise<void> {
  await db
    .update(agent_environment_profiles)
    .set({ is_default: false })
    .where(and(buildOwnershipCondition(owner), eq(agent_environment_profiles.is_default, true)));

  const flipped = await db
    .update(agent_environment_profiles)
    .set({ is_default: true })
    .where(and(buildOwnershipCondition(owner), eq(agent_environment_profiles.id, profileId)))
    .returning({ id: agent_environment_profiles.id });

  if (flipped.length !== 1) {
    throw new Error(
      `applyDefaultProfile: the default flip reached no profile for the owner (${String(
        flipped.length
      )} rows)`
    );
  }
}

/**
 * Set a profile as the default for an owner.
 * Clears any existing default first.
 */
export async function setDefaultProfile(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);

  await db.transaction(async tx => {
    // Owner-wide serialization: a create that also sets the default does its own
    // clear-then-set under this lock, and two interleaved pairs would collide on
    // the one-default-per-owner partial unique index.
    await lockProfileCreation(tx, owner);
    await applyDefaultProfile(tx, profileId, owner);
  });
}

/**
 * Clear the default profile for an owner.
 */
export async function clearDefaultProfile(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner
): Promise<void> {
  const updated = await db
    .update(agent_environment_profiles)
    .set({ is_default: false })
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .returning({ id: agent_environment_profiles.id });
  if (updated.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Profile not found' });
  }
}

/**
 * Resolve the owner's default profile by identifier only.
 *
 * Session preparation orders the profile layers from this id and reads the
 * applied profile's collections inside its own layer transaction. The id is
 * the only value it needs here.
 */
export async function getDefaultProfileId(
  db: WorkerDb,
  owner: ProfileOwner
): Promise<string | null> {
  const [profile] = await db
    .select({ id: agent_environment_profiles.id })
    .from(agent_environment_profiles)
    .where(and(buildOwnershipCondition(owner), eq(agent_environment_profiles.is_default, true)))
    .limit(1);

  return profile?.id ?? null;
}

/**
 * Get the default profile for an owner.
 * Returns null if no default is set.
 */
export async function getDefaultProfile(
  db: WorkerDb,
  owner: ProfileOwner
): Promise<ProfileResponse | null> {
  const [profile] = await db
    .select()
    .from(agent_environment_profiles)
    .where(and(buildOwnershipCondition(owner), eq(agent_environment_profiles.is_default, true)))
    .limit(1);

  if (!profile) {
    return null;
  }

  return getProfile(db, profile.id, owner);
}

/** Inputs for the single effective-default precedence rule. */
export type EffectiveDefaultProfileInput = {
  personalDefaultProfileId?: string | null;
  organizationDefaultProfileId?: string | null;
  /** Defaults to true; organization-scoped credentials set false. */
  includePersonalDefault?: boolean;
};

/**
 * Resolve the effective default profile shared by profile listings and session
 * preparation. A personal default takes precedence over the organization
 * default unless the credential is organization-scoped.
 */
export function resolveEffectiveDefaultProfileId(
  input: EffectiveDefaultProfileInput
): string | null {
  const personal = (input.includePersonalDefault ?? true) ? input.personalDefaultProfileId : null;
  return personal ?? input.organizationDefaultProfileId ?? null;
}

/**
 * Get the effective default profile ID for a user in org context.
 * Personal default takes precedence over org default — a user-specific
 * preference overrides the org-wide baseline. Organization-scoped credentials
 * pass `includePersonalDefault: false` so only the organization default applies.
 */
export async function getEffectiveDefaultProfileId(
  db: WorkerDb,
  userId: string,
  organizationId: string,
  options?: { includePersonalDefault?: boolean }
): Promise<string | null> {
  const includePersonalDefault = options?.includePersonalDefault ?? true;
  // One ownership-filtered read: the partial unique indexes on (owner,
  // is_default) guarantee at most one default per owner, and the ordering
  // keeps the personal default ahead of the organization default.
  const [defaultProfile] = await db
    .select({ id: agent_environment_profiles.id })
    .from(agent_environment_profiles)
    .where(
      and(
        eq(agent_environment_profiles.is_default, true),
        includePersonalDefault
          ? or(
              eq(agent_environment_profiles.owned_by_user_id, userId),
              eq(agent_environment_profiles.owned_by_organization_id, organizationId)
            )
          : eq(agent_environment_profiles.owned_by_organization_id, organizationId)
      )
    )
    .orderBy(
      sql`case when ${agent_environment_profiles.owned_by_user_id} = ${userId} then 0 else 1 end`
    )
    .limit(1);

  return defaultProfile?.id ?? null;
}

export type SessionProfileSelection = {
  explicitProfileId: string | null;
  repoBindingProfileId: string | null;
  defaultProfileId: string | null;
};

export type ResolveSessionProfileSelectionArgs = {
  profileId?: string;
  owner: ProfileOwner;
  userId?: string;
  includePersonalDefault?: boolean;
  repoFullName?: string;
  platform?: RepositoryPlatform;
  includeBinding: boolean;
  resolveDefault: boolean;
};

/**
 * Resolve every profile-selection input for session preparation in one
 * parameterized statement. Only the applicable subqueries are emitted, so an
 * explicit-only resolution with no profile named reads nothing. The binding,
 * explicit-access, and default lookups share that statement's snapshot.
 */
export async function resolveSessionProfileSelection(
  db: WorkerDb,
  args: ResolveSessionProfileSelectionArgs
): Promise<SessionProfileSelection> {
  const { profileId, owner, userId } = args;
  const selections: SQL[] = [];

  if (profileId) {
    // In org context, a user may also select their personal profile.
    const ownership =
      owner.type === 'organization' && userId
        ? or(buildOwnershipCondition(owner), buildOwnershipCondition({ type: 'user', id: userId }))
        : buildOwnershipCondition(owner);
    selections.push(sql`(
      select ${agent_environment_profiles.id}
      from ${agent_environment_profiles}
      where ${and(eq(agent_environment_profiles.id, profileId), ownership)}
      limit 1
    ) as "explicit_profile_id"`);
  }

  if (args.includeBinding && args.repoFullName && args.platform) {
    const bindingCondition = and(
      eq(
        agent_environment_profile_repo_bindings.repo_full_name,
        canonicalRepoFullName(args.repoFullName)
      ),
      eq(agent_environment_profile_repo_bindings.platform, args.platform),
      buildBindingOwnerCondition(owner)
    );
    selections.push(sql`(
      select ${agent_environment_profile_repo_bindings.profile_id}
      from ${agent_environment_profile_repo_bindings}
      where ${bindingCondition}
      limit 1
    ) as "repo_binding_profile_id"`);
  }

  if (args.resolveDefault && !profileId) {
    if (owner.type === 'organization' && userId) {
      const includePersonalDefault = args.includePersonalDefault ?? true;
      const defaultCondition = and(
        eq(agent_environment_profiles.is_default, true),
        includePersonalDefault
          ? or(
              eq(agent_environment_profiles.owned_by_user_id, userId),
              eq(agent_environment_profiles.owned_by_organization_id, owner.id)
            )
          : eq(agent_environment_profiles.owned_by_organization_id, owner.id)
      );
      selections.push(sql`(
        select ${agent_environment_profiles.id}
        from ${agent_environment_profiles}
        where ${defaultCondition}
        order by case when ${agent_environment_profiles.owned_by_user_id} = ${userId} then 0 else 1 end
        limit 1
      ) as "default_profile_id"`);
    } else {
      const defaultCondition = and(
        buildOwnershipCondition(owner),
        eq(agent_environment_profiles.is_default, true)
      );
      selections.push(sql`(
        select ${agent_environment_profiles.id}
        from ${agent_environment_profiles}
        where ${defaultCondition}
        limit 1
      ) as "default_profile_id"`);
    }
  }

  if (selections.length === 0) {
    return { explicitProfileId: null, repoBindingProfileId: null, defaultProfileId: null };
  }

  const result = await db.transaction(tx =>
    tx.execute(sql`select ${sql.join(selections, sql`, `)}`)
  );
  const row = result.rows[0] as unknown as
    | {
        explicit_profile_id?: string | null;
        repo_binding_profile_id?: string | null;
        default_profile_id?: string | null;
      }
    | undefined;
  return {
    explicitProfileId: row?.explicit_profile_id ?? null,
    repoBindingProfileId: row?.repo_binding_profile_id ?? null,
    defaultProfileId: row?.default_profile_id ?? null,
  };
}
