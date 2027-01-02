import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_agents,
  agent_environment_profiles,
  type AgentEnvironmentProfileAgent,
} from '@kilocode/db/schema';
import { StoredAgentConfigSchema, type AgentConfig } from '@kilocode/db/schema-types';
import { isReservedAgentSlug } from '@kilocode/app-shared/agent-profile';
import { and, asc, eq, count, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import type { ProfileOwner, ProfileAgentResponse } from './types';
import {
  buildEffectiveDefaultLookup,
  buildOwnershipCondition,
  buildProfileCollectionCondition,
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
 * Internal: pass `owner` to constrain the read to that owner; callers that
 * omit it authorize separately.
 */
export async function listAgentsForProfile(
  db: WorkerDb,
  profileId: string,
  owner?: ProfileOwner
): Promise<ProfileAgentResponse[]> {
  const rows = await db
    .select()
    .from(agent_environment_profile_agents)
    .where(
      buildProfileCollectionCondition(agent_environment_profile_agents.profile_id, profileId, owner)
    )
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
 * With no `profileId`, one query resolves the winning effective default profile
 * in a scalar `LIMIT 1` subquery and reads only that profile's agents; personal
 * and organization defaults can never merge, and no default yields `[]`. When
 * the owner is an organization and `personalUserId` is supplied, the personal
 * default is allowed and ordered ahead of the organization default unless
 * `includePersonalDefault: false` excludes it.
 *
 * With an explicit `profileId`, ownership and the agent rows are resolved by
 * one LEFT JOIN: an accessible profile with no agents yields a single row with
 * no agent columns, while an absent or unowned profile yields no rows and
 * throws `NOT_FOUND`. When the owner is an organization and `personalUserId`
 * is supplied, the profile may also belong to that user, so an org-context
 * session can read a personal profile without an extra ownership lookup;
 * `includePersonalDefault: false` restricts that access to the organization
 * owner as well.
 */
export async function getProfileAgents(
  db: WorkerDb,
  profileId: string | undefined,
  owner: ProfileOwner,
  options: { personalUserId?: string; includePersonalDefault?: boolean } = {}
): Promise<ProfileAgentResponse[]> {
  const personalUserId =
    owner.type === 'organization' &&
    options.personalUserId !== undefined &&
    options.includePersonalDefault !== false
      ? options.personalUserId
      : undefined;
  const ownership =
    personalUserId !== undefined
      ? sql`(${agent_environment_profiles.owned_by_organization_id} = ${owner.id} OR ${agent_environment_profiles.owned_by_user_id} = ${personalUserId})`
      : buildOwnershipCondition(owner);

  if (profileId === undefined) {
    const lookup = buildEffectiveDefaultLookup({
      owner,
      personalUserId: options.personalUserId,
      includePersonalDefault: options.includePersonalDefault,
    });
    const precedence = lookup.orderBy ? sql` ORDER BY ${lookup.orderBy}` : sql``;
    const winningDefaultProfileId = sql`(SELECT ${agent_environment_profiles.id} FROM ${agent_environment_profiles} WHERE ${lookup.condition}${precedence} LIMIT 1)`;
    const rows = await db
      .select()
      .from(agent_environment_profile_agents)
      .where(sql`${agent_environment_profile_agents.profile_id} = ${winningDefaultProfileId}`)
      .orderBy(agent_environment_profile_agents.slug);
    return rows.map(toResponse);
  }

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

/** Raw stored agent fields needed to materialize session entries. */
export type StoredAgentForSessionRow = {
  slug: string;
  name: string;
  config: unknown;
};

/**
 * Split stored agents into session-materializable agents and reserved slugs.
 * Shared by the per-profile getter and the batched session read so both
 * validate stored configs and report skipped rows identically.
 */
export function materializeAgentsForSession(rows: StoredAgentForSessionRow[]): SessionAgents {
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

/** Session column projection shared by the per-profile and batched reads. */
export const profileAgentsSessionColumns = {
  slug: agent_environment_profile_agents.slug,
  name: agent_environment_profile_agents.name,
  config: agent_environment_profile_agents.config,
} as const;

/** Session sort order shared by the per-profile and batched reads. */
export const profileAgentsSessionOrder = [asc(agent_environment_profile_agents.slug)];

/**
 * A stored agent whose id belongs to the CLI stays visible in the profile
 * editor, and a session materializes only the agents that have an id of their
 * own.
 */
export async function getAgentsForSession(db: WorkerDb, profileId: string): Promise<SessionAgents> {
  const rows = await db
    .select(profileAgentsSessionColumns)
    .from(agent_environment_profile_agents)
    .where(eq(agent_environment_profile_agents.profile_id, profileId))
    .orderBy(...profileAgentsSessionOrder);
  return materializeAgentsForSession(rows);
}
