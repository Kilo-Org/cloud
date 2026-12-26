import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_agents,
  agent_environment_profiles,
  type AgentEnvironmentProfileAgent,
} from '@kilocode/db/schema';
import { StoredAgentConfigSchema, type AgentConfig } from '@kilocode/db/schema-types';
import { isReservedAgentSlug } from '@kilocode/app-shared/agent-profile';
import { and, eq, count, or, sql, type SQL } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import type { ProfileOwner, ProfileAgentResponse } from './types';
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

export type ResolveProfileAgentsInput = {
  userId: string;
  /** When present, profiles owned by this organization are eligible. */
  organizationId?: string;
  /** When present, resolve this profile instead of the effective default. */
  profileId?: string;
  /**
   * Whether the caller's personal profiles are eligible. Organization-delegated
   * credentials set false so personal profiles are never read or returned.
   */
  includePersonal?: boolean;
};

function eligibleProfileOwnership(input: ResolveProfileAgentsInput): SQL | undefined {
  if (input.organizationId === undefined) {
    return input.includePersonal === false
      ? sql`false`
      : eq(agent_environment_profiles.owned_by_user_id, input.userId);
  }

  const organization = eq(
    agent_environment_profiles.owned_by_organization_id,
    input.organizationId
  );
  if (input.includePersonal === false) {
    return organization;
  }
  const personal = eq(agent_environment_profiles.owned_by_user_id, input.userId);
  return or(personal, organization);
}

function toResponseFromColumns(row: {
  id: string;
  slug: string;
  name: string;
  config: unknown;
  createdAt: string | null;
  updatedAt: string | null;
}): ProfileAgentResponse {
  const config = StoredAgentConfigSchema.parse(row.config ?? {});
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    config,
    createdAt: row.createdAt ?? '',
    updatedAt: row.updatedAt ?? '',
  };
}

/**
 * Resolve either an explicit profile's agents or the effective default
 * profile's agents in a single read, ownership checked.
 *
 * An explicit profile is an ownership-filtered left join: a missing or foreign
 * profile yields no rows and throws NOT_FOUND, while an owned profile with no
 * agents yields one row with a null agent and resolves to an empty list.
 *
 * With no explicit profile, the effective default follows
 * `getEffectiveDefaultProfileId`: a personal default precedes the organization
 * default unless personal profiles are excluded for the credential. No default
 * profile resolves to an empty list.
 */
export async function getResolvedProfileAgents(
  db: WorkerDb,
  input: ResolveProfileAgentsInput
): Promise<ProfileAgentResponse[]> {
  const ownership = eligibleProfileOwnership(input);

  if (input.profileId !== undefined) {
    const rows = await db
      .select({
        profileId: agent_environment_profiles.id,
        agentId: agent_environment_profile_agents.id,
        slug: agent_environment_profile_agents.slug,
        name: agent_environment_profile_agents.name,
        config: agent_environment_profile_agents.config,
        createdAt: agent_environment_profile_agents.created_at,
        updatedAt: agent_environment_profile_agents.updated_at,
      })
      .from(agent_environment_profiles)
      .leftJoin(
        agent_environment_profile_agents,
        eq(agent_environment_profile_agents.profile_id, agent_environment_profiles.id)
      )
      .where(and(eq(agent_environment_profiles.id, input.profileId), ownership))
      .orderBy(agent_environment_profile_agents.slug);

    if (rows.length === 0) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Profile not found' });
    }

    return rows.flatMap(row =>
      row.agentId === null
        ? []
        : [
            toResponseFromColumns({
              id: row.agentId,
              slug: row.slug ?? '',
              name: row.name ?? '',
              config: row.config,
              createdAt: row.createdAt,
              updatedAt: row.updatedAt,
            }),
          ]
    );
  }

  const targetProfile = db.$with('target_profile').as(
    db
      .select({ id: agent_environment_profiles.id })
      .from(agent_environment_profiles)
      .where(and(eq(agent_environment_profiles.is_default, true), ownership))
      .orderBy(
        sql`case when ${agent_environment_profiles.owned_by_user_id} = ${input.userId} then 0 else 1 end`
      )
      .limit(1)
  );

  const rows = await db
    .with(targetProfile)
    .select({
      agentId: agent_environment_profile_agents.id,
      slug: agent_environment_profile_agents.slug,
      name: agent_environment_profile_agents.name,
      config: agent_environment_profile_agents.config,
      createdAt: agent_environment_profile_agents.created_at,
      updatedAt: agent_environment_profile_agents.updated_at,
    })
    .from(targetProfile)
    .innerJoin(
      agent_environment_profile_agents,
      eq(agent_environment_profile_agents.profile_id, targetProfile.id)
    )
    .orderBy(agent_environment_profile_agents.slug);

  return rows.map(row =>
    toResponseFromColumns({
      id: row.agentId,
      slug: row.slug ?? '',
      name: row.name ?? '',
      config: row.config,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })
  );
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
