import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_kilo_commands,
  agent_environment_profiles,
  type AgentEnvironmentProfileKiloCommand,
} from '@kilocode/db/schema';
import { and, eq, count, asc, inArray, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import type { ProfileOwner, ProfileKiloCommandResponse } from './types';
import {
  buildOwnershipCondition,
  buildProfileCollectionCondition,
  lockProfileOwnership,
  verifyProfileOwnership,
} from './profile-utils';
import {
  MAX_PROFILE_KILO_COMMANDS,
  MAX_KILO_COMMAND_NAME_LENGTH,
  MAX_KILO_COMMAND_TEMPLATE_LENGTH,
  MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
  MAX_KILO_COMMAND_AGENT_LENGTH,
  MAX_KILO_COMMAND_MODEL_LENGTH,
  BUILTIN_COMMAND_NAMES,
  kiloCommandNameSchema,
  kiloCommandReorderIdsSchema,
  kiloCommandCreateInputSchema,
  kiloCommandUpdateInputSchema,
  type KiloCommandCreateInput,
  type KiloCommandUpdateInput,
} from './contracts/kilo-commands';

export {
  MAX_PROFILE_KILO_COMMANDS,
  MAX_KILO_COMMAND_NAME_LENGTH,
  MAX_KILO_COMMAND_TEMPLATE_LENGTH,
  MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
  MAX_KILO_COMMAND_AGENT_LENGTH,
  MAX_KILO_COMMAND_MODEL_LENGTH,
  BUILTIN_COMMAND_NAMES,
  kiloCommandNameSchema,
  kiloCommandReorderIdsSchema,
  kiloCommandCreateInputSchema,
  kiloCommandUpdateInputSchema,
};
export type { KiloCommandCreateInput, KiloCommandUpdateInput };

type KiloCommandWriteTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

function toResponse(row: AgentEnvironmentProfileKiloCommand): ProfileKiloCommandResponse {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    template: row.template,
    agent: row.agent,
    model: row.model,
    subtask: row.subtask,
    enabled: row.enabled,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function assertCommandLimit(
  tx: KiloCommandWriteTransaction,
  profileId: string
): Promise<void> {
  const [row] = await tx
    .select({ n: count() })
    .from(agent_environment_profile_kilo_commands)
    .where(eq(agent_environment_profile_kilo_commands.profile_id, profileId));
  if (Number(row.n) >= MAX_PROFILE_KILO_COMMANDS) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `Profiles are limited to ${MAX_PROFILE_KILO_COMMANDS} custom commands`,
    });
  }
}

function commandNotFound(): TRPCError {
  return new TRPCError({ code: 'NOT_FOUND', message: 'Command not found' });
}

async function assertCommandExists(
  db: WorkerDb,
  commandId: string,
  profileId: string
): Promise<void> {
  const [row] = await db
    .select({ id: agent_environment_profile_kilo_commands.id })
    .from(agent_environment_profile_kilo_commands)
    .where(
      and(
        eq(agent_environment_profile_kilo_commands.id, commandId),
        eq(agent_environment_profile_kilo_commands.profile_id, profileId)
      )
    )
    .limit(1);
  if (!row) {
    throw commandNotFound();
  }
}

export async function listKiloCommandsForProfile(
  db: WorkerDb,
  profileId: string,
  owner?: ProfileOwner
): Promise<ProfileKiloCommandResponse[]> {
  const rows = await db
    .select()
    .from(agent_environment_profile_kilo_commands)
    .where(
      buildProfileCollectionCondition(
        agent_environment_profile_kilo_commands.profile_id,
        profileId,
        owner
      )
    )
    .orderBy(
      asc(agent_environment_profile_kilo_commands.sort_order),
      asc(agent_environment_profile_kilo_commands.name)
    );
  return rows.map(toResponse);
}

/**
 * A profile's slash commands for a caller who holds the profile, ownership
 * checked. The profile editor's Slash commands screen renders these and
 * nothing else the profile carries.
 */
export async function getProfileKiloCommands(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner
): Promise<ProfileKiloCommandResponse[]> {
  const rows = await db
    .select()
    .from(agent_environment_profiles)
    .leftJoin(
      agent_environment_profile_kilo_commands,
      eq(agent_environment_profile_kilo_commands.profile_id, agent_environment_profiles.id)
    )
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .orderBy(
      asc(agent_environment_profile_kilo_commands.sort_order),
      asc(agent_environment_profile_kilo_commands.name)
    );

  if (rows.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Profile not found' });
  }

  const commands: ProfileKiloCommandResponse[] = [];
  for (const row of rows) {
    const command = row.agent_environment_profile_kilo_commands;
    if (command) {
      commands.push(toResponse(command));
    }
  }
  return commands;
}

export async function createKiloCommand(
  db: WorkerDb,
  profileId: string,
  input: KiloCommandCreateInput,
  owner: ProfileOwner
): Promise<{ id: string }> {
  return await db.transaction(async tx => {
    // Lock the owning profile row so ownership, the cap count and the insert
    // are one serialized unit, keeping concurrent creates within the cap.
    await lockProfileOwnership(tx, profileId, owner);

    await assertCommandLimit(tx, profileId);

    const [row] = await tx
      .insert(agent_environment_profile_kilo_commands)
      .values({
        profile_id: profileId,
        name: input.name,
        description: input.description ?? null,
        template: input.template,
        agent: input.agent ?? null,
        model: input.model ?? null,
        subtask: input.subtask ?? false,
      })
      .returning({ id: agent_environment_profile_kilo_commands.id });

    return { id: row.id };
  });
}

export async function updateKiloCommand(
  db: WorkerDb,
  profileId: string,
  commandId: string,
  input: KiloCommandUpdateInput,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);

  const updates: Partial<AgentEnvironmentProfileKiloCommand> = {};
  if (input.name !== undefined) updates.name = input.name;
  if (input.description !== undefined) updates.description = input.description;
  if (input.template !== undefined) updates.template = input.template;
  if (input.agent !== undefined) updates.agent = input.agent;
  if (input.model !== undefined) updates.model = input.model;
  if (input.subtask !== undefined) updates.subtask = input.subtask;

  if (Object.keys(updates).length === 0) {
    await assertCommandExists(db, commandId, profileId);
    return;
  }

  const updated = await db
    .update(agent_environment_profile_kilo_commands)
    .set(updates)
    .where(
      and(
        eq(agent_environment_profile_kilo_commands.id, commandId),
        eq(agent_environment_profile_kilo_commands.profile_id, profileId)
      )
    )
    .returning({ id: agent_environment_profile_kilo_commands.id });
  if (updated.length === 0) {
    throw commandNotFound();
  }
}

export async function deleteKiloCommand(
  db: WorkerDb,
  profileId: string,
  commandId: string,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);
  const deleted = await db
    .delete(agent_environment_profile_kilo_commands)
    .where(
      and(
        eq(agent_environment_profile_kilo_commands.id, commandId),
        eq(agent_environment_profile_kilo_commands.profile_id, profileId)
      )
    )
    .returning({ id: agent_environment_profile_kilo_commands.id });
  if (deleted.length === 0) {
    throw commandNotFound();
  }
}

export async function setKiloCommandEnabled(
  db: WorkerDb,
  profileId: string,
  commandId: string,
  enabled: boolean,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);
  const updated = await db
    .update(agent_environment_profile_kilo_commands)
    .set({ enabled })
    .where(
      and(
        eq(agent_environment_profile_kilo_commands.id, commandId),
        eq(agent_environment_profile_kilo_commands.profile_id, profileId)
      )
    )
    .returning({ id: agent_environment_profile_kilo_commands.id });
  if (updated.length === 0) {
    throw commandNotFound();
  }
}

export async function reorderKiloCommands(
  db: WorkerDb,
  profileId: string,
  orderedIds: string[],
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);

  if (orderedIds.length > MAX_PROFILE_KILO_COMMANDS) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `At most ${MAX_PROFILE_KILO_COMMANDS} commands can be reordered`,
    });
  }
  if (new Set(orderedIds).size !== orderedIds.length) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Command IDs must be unique' });
  }
  if (orderedIds.length === 0) {
    return;
  }

  await db.transaction(async tx => {
    const updated = await tx
      .update(agent_environment_profile_kilo_commands)
      .set({
        sort_order: sql`CASE ${agent_environment_profile_kilo_commands.id} ${sql.join(
          orderedIds.map((id, position) => sql`WHEN ${id}::uuid THEN ${position}::integer`),
          sql` `
        )} END`,
      })
      .where(
        and(
          eq(agent_environment_profile_kilo_commands.profile_id, profileId),
          inArray(agent_environment_profile_kilo_commands.id, orderedIds)
        )
      )
      .returning({ id: agent_environment_profile_kilo_commands.id });
    if (updated.length !== orderedIds.length) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Command order changed. Refresh and try again.',
      });
    }
  });
}

export type KiloCommandForSession = {
  name: string;
  description: string | null;
  template: string;
  agent: string | null;
  model: string | null;
  subtask: boolean;
};

/** Session column projection shared by the per-profile and batched reads. */
export const profileKiloCommandsSessionColumns = {
  name: agent_environment_profile_kilo_commands.name,
  description: agent_environment_profile_kilo_commands.description,
  template: agent_environment_profile_kilo_commands.template,
  agent: agent_environment_profile_kilo_commands.agent,
  model: agent_environment_profile_kilo_commands.model,
  subtask: agent_environment_profile_kilo_commands.subtask,
} as const;

/** Session filter shared by the per-profile and batched reads. */
export const profileKiloCommandsSessionFilter = eq(
  agent_environment_profile_kilo_commands.enabled,
  true
);

/** Session sort order shared by the per-profile and batched reads. */
export const profileKiloCommandsSessionOrder = [
  asc(agent_environment_profile_kilo_commands.sort_order),
  asc(agent_environment_profile_kilo_commands.name),
];

export async function getKiloCommandsForSession(
  db: WorkerDb,
  profileId: string
): Promise<KiloCommandForSession[]> {
  const rows = await db
    .select(profileKiloCommandsSessionColumns)
    .from(agent_environment_profile_kilo_commands)
    .where(
      and(
        eq(agent_environment_profile_kilo_commands.profile_id, profileId),
        profileKiloCommandsSessionFilter
      )
    )
    .orderBy(...profileKiloCommandsSessionOrder);
  return rows;
}
