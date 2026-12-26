import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_agents,
  agent_environment_profiles,
  type AgentEnvironmentProfileAgent,
} from '@kilocode/db/schema';
import { StoredAgentConfigSchema, type AgentConfig } from '@kilocode/db/schema-types';
import { isReservedAgentSlug } from '@kilocode/app-shared/agent-profile';
import { and, asc, count, eq, or, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import type { ProfileOwner, ProfileOwnerType, ProfileAgentResponse } from './types';
import { lockProfileOwnership, verifyProfileOwnership } from './profile-utils';
import {
  MAX_PROFILE_AGENTS,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_SLUG_LENGTH,
  BUILTIN_AGENT_SLUGS,
  agentSlugSchema,
  agentNameSchema,
  agentCreateInputSchema,
  agentUpdateInputSchema,
  type AgentCreateInput,
  type AgentUpdateInput,
} from './contracts/agents';

export {
  MAX_PROFILE_AGENTS,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_SLUG_LENGTH,
  BUILTIN_AGENT_SLUGS,
  agentSlugSchema,
  agentNameSchema,
  agentCreateInputSchema,
  agentUpdateInputSchema,
};
export type { AgentCreateInput, AgentUpdateInput };

type AgentWriteTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

function toResponse(row: AgentEnvironmentProfileAgent): ProfileAgentResponse {
  // Parse rather than cast so a malformed stored row surfaces as a clear
  // validation error instead of crashing downstream consumers.
  const config = StoredAgentConfigSchema.parse(row.config ?? {});
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    config,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function assertAgentLimit(tx: AgentWriteTransaction, profileId: string): Promise<void> {
  const [row] = await tx
    .select({ n: count() })
    .from(agent_environment_profile_agents)
    .where(eq(agent_environment_profile_agents.profile_id, profileId));
  if (Number(row.n) >= MAX_PROFILE_AGENTS) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `Profiles are limited to ${MAX_PROFILE_AGENTS} agents`,
    });
  }
}

function agentNotFound(): TRPCError {
  return new TRPCError({ code: 'NOT_FOUND', message: 'Agent not found' });
}

async function assertAgentExists(db: WorkerDb, agentId: string, profileId: string): Promise<void> {
  const [row] = await db
    .select({ id: agent_environment_profile_agents.id })
    .from(agent_environment_profile_agents)
    .where(
      and(
        eq(agent_environment_profile_agents.id, agentId),
        eq(agent_environment_profile_agents.profile_id, profileId)
      )
    )
    .limit(1);
  if (!row) {
    throw agentNotFound();
  }
}

/**
 * List all agents for a profile in slug order.
 * Internal: no ownership check; used by `profile-service.getProfile`.
 */
export async function listAgentsForProfile(
  db: WorkerDb,
  profileId: string
): Promise<ProfileAgentResponse[]> {
  const rows = await db
    .select()
    .from(agent_environment_profile_agents)
    .where(eq(agent_environment_profile_agents.profile_id, profileId))
    .orderBy(agent_environment_profile_agents.slug);
  return rows.map(toResponse);
}

/**
 * A profile's agents for a caller who holds the profile, ownership checked.
 *
 * The new-session role picker and the session's active-profile chip map custom
 * modes from these agents only; reading the whole profile for them transfers
 * every skill's markdown and companion files for nothing.
 */
export async function getProfileAgents(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner
): Promise<ProfileAgentResponse[]> {
  await verifyProfileOwnership(db, profileId, owner);
  return listAgentsForProfile(db, profileId);
}

export type EffectiveProfileAgentsInput = {
  userId: string;
  organizationId?: string;
  profileId?: string | null;
  /** Defaults to true; organization-scoped credentials set false. */
  includePersonal?: boolean;
};

export type EffectiveProfileAgentsResult = {
  profileId: string | null;
  ownerType: ProfileOwnerType | null;
  agents: ProfileAgentResponse[];
};

function effectiveProfileOwnershipCondition(input: EffectiveProfileAgentsInput) {
  const userCondition = eq(agent_environment_profiles.owned_by_user_id, input.userId);
  if (input.organizationId === undefined) {
    return userCondition;
  }
  const organizationCondition = eq(
    agent_environment_profiles.owned_by_organization_id,
    input.organizationId
  );
  if (!(input.includePersonal ?? true)) {
    return organizationCondition;
  }
  return or(organizationCondition, userCondition);
}

/**
 * Resolve the profile whose agents a session offers in one read: an explicit
 * `profileId` scoped to the caller's allowed owners, or — when omitted — the
 * effective default profile (personal default over the organization default
 * unless the credential is organization-scoped). Returns `null` profile and no
 * agents when no default is set; an explicit profile outside the allowed scope
 * throws NOT_FOUND.
 */
export async function getEffectiveProfileAgents(
  db: WorkerDb,
  input: EffectiveProfileAgentsInput
): Promise<EffectiveProfileAgentsResult> {
  const profileId = input.profileId ?? null;
  const ownership = effectiveProfileOwnershipCondition(input);
  const profileCondition =
    profileId === null
      ? and(ownership, eq(agent_environment_profiles.is_default, true))
      : and(ownership, eq(agent_environment_profiles.id, profileId));

  const effectiveProfile = db.$with('effective_profile').as(
    db
      .select({
        id: agent_environment_profiles.id,
        ownerType:
          sql<ProfileOwnerType>`case when ${agent_environment_profiles.owned_by_organization_id} is not null then 'organization' else 'user' end`.as(
            'owner_type'
          ),
      })
      .from(agent_environment_profiles)
      .where(profileCondition)
      .orderBy(
        sql`case when ${agent_environment_profiles.owned_by_user_id} = ${input.userId} then 0 else 1 end`
      )
      .limit(1)
  );

  const rows = await db
    .with(effectiveProfile)
    .select({
      profileId: effectiveProfile.id,
      ownerType: effectiveProfile.ownerType,
      agent: agent_environment_profile_agents,
    })
    .from(effectiveProfile)
    .leftJoin(
      agent_environment_profile_agents,
      eq(agent_environment_profile_agents.profile_id, effectiveProfile.id)
    )
    .orderBy(asc(agent_environment_profile_agents.slug));

  const first = rows[0];
  if (!first) {
    if (profileId !== null) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Profile not found' });
    }
    return { profileId: null, ownerType: null, agents: [] };
  }

  const agents: ProfileAgentResponse[] = [];
  for (const row of rows) {
    // A LEFT JOIN row for a profile with no agents carries no agent columns.
    const agent = row.agent;
    if (agent?.id) {
      agents.push(toResponse(agent));
    }
  }

  return {
    profileId: first.profileId,
    ownerType: first.ownerType,
    agents,
  };
}

export async function createAgent(
  db: WorkerDb,
  profileId: string,
  input: AgentCreateInput,
  owner: ProfileOwner
): Promise<{ id: string }> {
  return await db.transaction(async tx => {
    // Lock the owning profile row so ownership, the cap count and the insert
    // are one serialized unit, keeping concurrent creates within the cap.
    await lockProfileOwnership(tx, profileId, owner);

    await assertAgentLimit(tx, profileId);

    const [row] = await tx
      .insert(agent_environment_profile_agents)
      .values({
        profile_id: profileId,
        slug: input.slug,
        name: input.name,
        config: input.config,
      })
      .returning({ id: agent_environment_profile_agents.id });

    return { id: row.id };
  });
}

export async function updateAgent(
  db: WorkerDb,
  profileId: string,
  agentId: string,
  input: AgentUpdateInput,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);

  const updates: Partial<AgentEnvironmentProfileAgent> = {};
  if (input.slug !== undefined) updates.slug = input.slug;
  if (input.name !== undefined) updates.name = input.name;
  if (input.config !== undefined) updates.config = input.config;

  if (Object.keys(updates).length === 0) {
    await assertAgentExists(db, agentId, profileId);
    return;
  }

  const updated = await db
    .update(agent_environment_profile_agents)
    .set(updates)
    .where(
      and(
        eq(agent_environment_profile_agents.id, agentId),
        eq(agent_environment_profile_agents.profile_id, profileId)
      )
    )
    .returning({ id: agent_environment_profile_agents.id });
  if (updated.length === 0) {
    throw agentNotFound();
  }
}

export async function deleteAgent(
  db: WorkerDb,
  profileId: string,
  agentId: string,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);
  const deleted = await db
    .delete(agent_environment_profile_agents)
    .where(
      and(
        eq(agent_environment_profile_agents.id, agentId),
        eq(agent_environment_profile_agents.profile_id, profileId)
      )
    )
    .returning({ id: agent_environment_profile_agents.id });
  if (deleted.length === 0) {
    throw agentNotFound();
  }
}

/**
 * Shape used for session materialization.
 * Internal: no ownership check.
 */
export type AgentForSession = {
  slug: string;
  name: string;
  config: AgentConfig;
};

export type SessionAgents = {
  /** The agents a session materializes. */
  agents: AgentForSession[];
  /**
   * Stored agents left out because their id belongs to the CLI. A caller logs
   * them so a stored row that stops applying is measurable.
   */
  skippedSlugs: string[];
};

/**
 * A stored agent whose id belongs to the CLI stays visible in the profile
 * editor, and a session materializes only the agents that have an id of their
 * own.
 */
export async function getAgentsForSession(db: WorkerDb, profileId: string): Promise<SessionAgents> {
  const rows = await db
    .select({
      slug: agent_environment_profile_agents.slug,
      name: agent_environment_profile_agents.name,
      config: agent_environment_profile_agents.config,
    })
    .from(agent_environment_profile_agents)
    .where(eq(agent_environment_profile_agents.profile_id, profileId))
    .orderBy(agent_environment_profile_agents.slug);
  return {
    agents: rows
      .filter(row => !isReservedAgentSlug(row.slug))
      .map(row => ({
        slug: row.slug,
        name: row.name,
        config: StoredAgentConfigSchema.parse(row.config ?? {}),
      })),
    skippedSlugs: rows.filter(row => isReservedAgentSlug(row.slug)).map(row => row.slug),
  };
}
