import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_instructions,
  agent_environment_profiles,
  type AgentEnvironmentProfileInstruction,
} from '@kilocode/db/schema';
import { and, eq, count, asc } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import type { ProfileOwner, ProfileInstructionMetadata, ProfileInstructionResponse } from './types';
import {
  buildOwnershipCondition,
  buildProfileCollectionCondition,
  lockProfileOwnership,
  verifyProfileOwnership,
} from './profile-utils';
import {
  MAX_IMPORT_INSTRUCTIONS,
  instructionImportSchema,
  instructionNameSchema,
} from './import/instructions';

/**
 * Instruction files share the import contract's limits and name rules: a
 * single owner (`./import/instructions`) decides the slug shape, the reserved
 * `cloud-agent` name, the per-profile cap, and the content cap, so storage and
 * import cannot drift.
 */
export const MAX_PROFILE_INSTRUCTIONS = MAX_IMPORT_INSTRUCTIONS;
export const instructionCreateInputSchema = instructionImportSchema;
export const instructionUpdateInputSchema = z.object({
  name: instructionNameSchema.optional(),
  content: instructionImportSchema.shape.content.optional(),
});
export type InstructionCreateInput = z.infer<typeof instructionCreateInputSchema>;
export type InstructionUpdateInput = z.infer<typeof instructionUpdateInputSchema>;

type InstructionWriteTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

function toResponse(row: AgentEnvironmentProfileInstruction): ProfileInstructionResponse {
  return {
    id: row.id,
    name: row.name,
    content: row.content,
    enabled: row.enabled,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMetadataResponse(row: {
  id: string;
  name: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}): ProfileInstructionMetadata {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function assertInstructionLimit(
  tx: InstructionWriteTransaction,
  profileId: string
): Promise<void> {
  const [row] = await tx
    .select({ n: count() })
    .from(agent_environment_profile_instructions)
    .where(eq(agent_environment_profile_instructions.profile_id, profileId));
  if (Number(row.n) >= MAX_PROFILE_INSTRUCTIONS) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `Profiles are limited to ${MAX_PROFILE_INSTRUCTIONS} instruction files`,
    });
  }
}

export async function listInstructionsForProfile(
  db: WorkerDb,
  profileId: string,
  owner?: ProfileOwner
): Promise<ProfileInstructionResponse[]> {
  const rows = await db
    .select()
    .from(agent_environment_profile_instructions)
    .where(
      buildProfileCollectionCondition(
        agent_environment_profile_instructions.profile_id,
        profileId,
        owner
      )
    )
    .orderBy(asc(agent_environment_profile_instructions.name));
  return rows.map(toResponse);
}

/**
 * Instruction rows for list surfaces: project only the metadata the list
 * renders and never select the markdown `content` column.
 */
export async function listInstructionMetadataForProfile(
  db: WorkerDb,
  profileId: string
): Promise<ProfileInstructionMetadata[]> {
  const rows = await db
    .select({
      id: agent_environment_profile_instructions.id,
      name: agent_environment_profile_instructions.name,
      enabled: agent_environment_profile_instructions.enabled,
      createdAt: agent_environment_profile_instructions.created_at,
      updatedAt: agent_environment_profile_instructions.updated_at,
    })
    .from(agent_environment_profile_instructions)
    .where(eq(agent_environment_profile_instructions.profile_id, profileId))
    .orderBy(asc(agent_environment_profile_instructions.name));
  return rows.map(toMetadataResponse);
}

/**
 * A profile's instruction files for a caller who holds the profile, ownership
 * checked. The profile editor's Instructions screen renders these and nothing
 * else the profile carries.
 */
export async function getProfileInstructions(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner
): Promise<ProfileInstructionResponse[]> {
  const rows = await db
    .select()
    .from(agent_environment_profiles)
    .leftJoin(
      agent_environment_profile_instructions,
      eq(agent_environment_profile_instructions.profile_id, agent_environment_profiles.id)
    )
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .orderBy(asc(agent_environment_profile_instructions.name));

  if (rows.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Profile not found' });
  }

  const instructions: ProfileInstructionResponse[] = [];
  for (const row of rows) {
    const instruction = row.agent_environment_profile_instructions;
    if (instruction) {
      instructions.push(toResponse(instruction));
    }
  }
  return instructions;
}

/**
 * A profile's instruction metadata for a caller who holds the profile,
 * ownership checked. List screens render rows from this projection.
 */
export async function getProfileInstructionMetadata(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner
): Promise<ProfileInstructionMetadata[]> {
  const rows = await db
    .select({
      id: agent_environment_profile_instructions.id,
      name: agent_environment_profile_instructions.name,
      enabled: agent_environment_profile_instructions.enabled,
      createdAt: agent_environment_profile_instructions.created_at,
      updatedAt: agent_environment_profile_instructions.updated_at,
    })
    .from(agent_environment_profiles)
    .leftJoin(
      agent_environment_profile_instructions,
      eq(agent_environment_profile_instructions.profile_id, agent_environment_profiles.id)
    )
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .orderBy(asc(agent_environment_profile_instructions.name));

  if (rows.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Profile not found' });
  }

  return rows
    .filter(
      (
        row
      ): row is {
        id: string;
        name: string;
        enabled: boolean;
        createdAt: string;
        updatedAt: string;
      } => row.id !== null
    )
    .map(toMetadataResponse);
}

/**
 * A single instruction with its full content for a caller who holds the
 * profile. Used when opening one instruction for editing or read-only view.
 */
export async function getProfileInstruction(
  db: WorkerDb,
  profileId: string,
  instructionId: string,
  owner: ProfileOwner
): Promise<ProfileInstructionResponse> {
  await verifyProfileOwnership(db, profileId, owner);
  const [row] = await db
    .select()
    .from(agent_environment_profile_instructions)
    .where(
      and(
        eq(agent_environment_profile_instructions.id, instructionId),
        eq(agent_environment_profile_instructions.profile_id, profileId)
      )
    )
    .limit(1);
  if (!row) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Instruction not found' });
  }
  return toResponse(row);
}

export async function createInstruction(
  db: WorkerDb,
  profileId: string,
  input: InstructionCreateInput,
  owner: ProfileOwner
): Promise<{ id: string }> {
  const parsed = instructionCreateInputSchema.parse(input);

  return await db.transaction(async tx => {
    // Lock the owning profile row so ownership, the cap count and the insert
    // are one serialized unit. Without the lock two concurrent creates each
    // observe headroom and both insert, exceeding the per-profile cap.
    await lockProfileOwnership(tx, profileId, owner);

    await assertInstructionLimit(tx, profileId);

    const [row] = await tx
      .insert(agent_environment_profile_instructions)
      .values({
        profile_id: profileId,
        name: parsed.name,
        content: parsed.content,
      })
      .returning({ id: agent_environment_profile_instructions.id });

    return { id: row.id };
  });
}

export async function updateInstruction(
  db: WorkerDb,
  profileId: string,
  instructionId: string,
  input: InstructionUpdateInput,
  owner: ProfileOwner
): Promise<void> {
  const parsed = instructionUpdateInputSchema.parse(input);
  await verifyProfileOwnership(db, profileId, owner);

  const instructionMatch = and(
    eq(agent_environment_profile_instructions.id, instructionId),
    eq(agent_environment_profile_instructions.profile_id, profileId)
  );

  const updates: Partial<AgentEnvironmentProfileInstruction> = {};
  if (parsed.name !== undefined) updates.name = parsed.name;
  if (parsed.content !== undefined) updates.content = parsed.content;

  if (Object.keys(updates).length === 0) {
    const [row] = await db
      .select({ id: agent_environment_profile_instructions.id })
      .from(agent_environment_profile_instructions)
      .where(instructionMatch)
      .limit(1);
    if (!row) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Instruction not found' });
    }
    return;
  }

  const [row] = await db
    .update(agent_environment_profile_instructions)
    .set(updates)
    .where(instructionMatch)
    .returning({ id: agent_environment_profile_instructions.id });
  if (!row) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Instruction not found' });
  }
}

export async function deleteInstruction(
  db: WorkerDb,
  profileId: string,
  instructionId: string,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);
  const [row] = await db
    .delete(agent_environment_profile_instructions)
    .where(
      and(
        eq(agent_environment_profile_instructions.id, instructionId),
        eq(agent_environment_profile_instructions.profile_id, profileId)
      )
    )
    .returning({ id: agent_environment_profile_instructions.id });
  if (!row) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Instruction not found' });
  }
}

export async function setInstructionEnabled(
  db: WorkerDb,
  profileId: string,
  instructionId: string,
  enabled: boolean,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);
  const [row] = await db
    .update(agent_environment_profile_instructions)
    .set({ enabled })
    .where(
      and(
        eq(agent_environment_profile_instructions.id, instructionId),
        eq(agent_environment_profile_instructions.profile_id, profileId)
      )
    )
    .returning({ id: agent_environment_profile_instructions.id });
  if (!row) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Instruction not found' });
  }
}

export type InstructionForSession = {
  name: string;
  content: string;
};

/** Session column projection shared by the per-profile and batched reads. */
export const profileInstructionsSessionColumns = {
  name: agent_environment_profile_instructions.name,
  content: agent_environment_profile_instructions.content,
} as const;

/** Session filter shared by the per-profile and batched reads. */
export const profileInstructionsSessionFilter = eq(
  agent_environment_profile_instructions.enabled,
  true
);

/** Session sort order shared by the per-profile and batched reads. */
export const profileInstructionsSessionOrder = [asc(agent_environment_profile_instructions.name)];

export async function getInstructionsForSession(
  db: WorkerDb,
  profileId: string
): Promise<InstructionForSession[]> {
  const rows = await db
    .select(profileInstructionsSessionColumns)
    .from(agent_environment_profile_instructions)
    .where(
      and(
        eq(agent_environment_profile_instructions.profile_id, profileId),
        profileInstructionsSessionFilter
      )
    )
    .orderBy(...profileInstructionsSessionOrder);
  return rows;
}
