import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_agents,
  agent_environment_profiles,
  type AgentEnvironmentProfileAgent,
} from '@kilocode/db/schema';
import { StoredAgentConfigSchema, type AgentConfig } from '@kilocode/db/schema-types';
import { isReservedAgentSlug } from '@kilocode/app-shared/agent-profile';
import { and, eq, count, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import type { ProfileOwner, ProfileAgentResponse } from './types';
import {
  buildOwnershipCondition,
  lockProfileOwnership,
  verifyProfileOwnership,
} from './profile-utils';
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

// Static join predicate: the two tables never change, so build it once instead
// of reallocating the same SQL expression on every profile-agents read.
const profileAgentsJoinCondition = eq(
  agent_environment_profile_agents.profile_id,
  agent_environment_profiles.id
);

type StoredAgentRow = Pick<
  AgentEnvironmentProfileAgent,
  'id' | 'slug' | 'name' | 'config' | 'created_at' | 'updated_at'
>;

function toResponse(row: StoredAgentRow): ProfileAgentResponse {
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
 *
 * Ownership and the agent rows are resolved by one LEFT JOIN: an accessible
 * profile with no agents yields a single row with no agent columns, while an
 * absent or unowned profile yields no rows and throws `NOT_FOUND`. When the
 * owner is an organization and `personalUserId` is supplied, the profile may
 * also belong to that user, so an org-context session can read a personal
 * profile without an extra ownership lookup.
 */
export async function getProfileAgents(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner,
  options: { personalUserId?: string } = {}
): Promise<ProfileAgentResponse[]> {
  const ownership =
    owner.type === 'organization' && options.personalUserId !== undefined
      ? sql`(${agent_environment_profiles.owned_by_organization_id} = ${owner.id} OR ${agent_environment_profiles.owned_by_user_id} = ${options.personalUserId})`
      : buildOwnershipCondition(owner);
  const profileAndOwnership = sql`${agent_environment_profiles.id} = ${profileId} AND ${ownership}`;

  const rows = await db
    .select()
    .from(agent_environment_profiles)
    .leftJoin(agent_environment_profile_agents, profileAgentsJoinCondition)
    .where(profileAndOwnership)
    .orderBy(agent_environment_profile_agents.slug);

  if (rows.length === 0) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
  }

  const agents: ProfileAgentResponse[] = [];
  for (const row of rows) {
    const agent = row.agent_environment_profile_agents;
    if (agent) {
      agents.push(toResponse(agent));
    }
  }
  return agents;
}

/**
 * List the effective default profile's agents for a context, ownership checked.
 *
 * A personal context resolves the caller's default profile. An organization
 * context prefers the caller's personal default over the organization default
 * when `personalUserId` is supplied (personal credentials), and uses only the
 * organization default otherwise (organization-delegated credentials).
 *
 * The default profile lookup and its agent rows are one CTE query joined to
 * `agent_environment_profile_agents`, served by the partial unique default
 * indexes and the profile-id foreign-key index. An owner with no default
 * profile returns an empty list rather than throwing `NOT_FOUND`.
 */
export async function getEffectiveDefaultProfileAgents(
  db: WorkerDb,
  owner: ProfileOwner,
  options: { personalUserId?: string } = {}
): Promise<ProfileAgentResponse[]> {
  const personalUserId = options.personalUserId;
  const ownershipCondition =
    owner.type === 'user'
      ? sql`${agent_environment_profiles.owned_by_user_id} = ${owner.id}`
      : personalUserId !== undefined
        ? sql`(${agent_environment_profiles.owned_by_organization_id} = ${owner.id} OR ${agent_environment_profiles.owned_by_user_id} = ${personalUserId})`
        : sql`${agent_environment_profiles.owned_by_organization_id} = ${owner.id}`;
  const precedenceOrder =
    owner.type === 'organization' && personalUserId !== undefined
      ? sql`ORDER BY CASE WHEN ${agent_environment_profiles.owned_by_user_id} = ${personalUserId} THEN 0 ELSE 1 END`
      : sql``;

  const result = await db.execute<StoredAgentRow>(sql`
    WITH effective_default AS (
      SELECT ${agent_environment_profiles.id} AS id
      FROM ${agent_environment_profiles}
      WHERE ${agent_environment_profiles.is_default} = true
        AND ${ownershipCondition}
      ${precedenceOrder}
      LIMIT 1
    )
    SELECT
      a.id,
      a.slug,
      a.name,
      a.config,
      a.created_at,
      a.updated_at
    FROM effective_default d
    INNER JOIN ${agent_environment_profile_agents} a ON a.profile_id = d.id
    ORDER BY a.slug
  `);
  return result.rows.map(toResponse);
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
