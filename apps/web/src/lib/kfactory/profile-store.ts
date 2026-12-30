import { and, count, eq, inArray, sql } from 'drizzle-orm';
import { agent_environment_profile_skills, agent_environment_profiles } from '@kilocode/db/schema';
import type { WorkerDb } from '@kilocode/db';
import { TRPCError } from '@trpc/server';
import {
  MAX_PROFILE_SKILLS,
  createCustomSkill,
  createInstruction,
  createProfileWithContent,
  deleteSkill,
  getProfileInstructions,
  getProfileSkills,
  updateInstruction,
  updateSkill,
  type ProfileInstructionResponse,
  type ProfileOwner,
  type ProfileSkillResponse,
  type SecretEncryption,
} from '@kilocode/cloud-agent-profile';
import {
  getUniqueViolationConstraint,
  isProfileNameUniqueConstraint,
  isUniqueViolation,
} from '@/lib/db-errors';

export type KFactoryPersonalProfile = {
  id: string;
  name: string;
};

export type KFactoryProfileLookup =
  | { status: 'found'; profile: KFactoryPersonalProfile }
  | { status: 'missing' }
  | { status: 'organization' };

export type KFactoryCreatePersonalProfileResult =
  | { status: 'created'; profile: KFactoryPersonalProfile }
  | { status: 'name_conflict' }
  | { status: 'limit_reached' };

export type KFactoryProfileInstructionRecord = Pick<
  ProfileInstructionResponse,
  'id' | 'name' | 'content' | 'enabled'
>;

export type KFactoryProfileSkillRecord = Pick<
  ProfileSkillResponse,
  'id' | 'name' | 'sourceType' | 'rawMarkdown' | 'enabled'
>;

export type KFactorySkillSyncDelete = { name: string; skillId: string };
export type KFactorySkillSyncUpdate = { name: string; skillId: string; rawMarkdown: string };
export type KFactorySkillSyncCreate = { name: string; rawMarkdown: string };

export type KFactorySkillSyncPlan = {
  deletes: KFactorySkillSyncDelete[];
  updates: KFactorySkillSyncUpdate[];
  creates: KFactorySkillSyncCreate[];
};

export type KFactorySkillSyncDeleteResult = KFactorySkillSyncDelete & {
  status: 'deleted' | 'not_found' | 'failed';
};
export type KFactorySkillSyncUpdateResult = KFactorySkillSyncUpdate & {
  status: 'updated' | 'not_found' | 'failed';
};
export type KFactorySkillSyncCreateResult = KFactorySkillSyncCreate &
  ({ status: 'created'; id: string } | { status: 'conflict' | 'limit_reached' | 'failed' });

export type KFactorySkillSyncResult = {
  deletes: KFactorySkillSyncDeleteResult[];
  updates: KFactorySkillSyncUpdateResult[];
  creates: KFactorySkillSyncCreateResult[];
};

export function emptyKFactorySkillSyncResult(): KFactorySkillSyncResult {
  return { deletes: [], updates: [], creates: [] };
}

export type KFactoryProfileStore = {
  findPersonalProfileByName(name: string): Promise<KFactoryPersonalProfile | null>;
  lookupPersonalProfile(profileId: string): Promise<KFactoryProfileLookup>;
  createPersonalProfile(input: {
    id: string;
    name: string;
  }): Promise<KFactoryCreatePersonalProfileResult>;
  listInstructions(profileId: string): Promise<KFactoryProfileInstructionRecord[]>;
  listSkills(profileId: string): Promise<KFactoryProfileSkillRecord[]>;
  createInstruction(
    profileId: string,
    input: { name: string; content: string }
  ): Promise<{ id: string }>;
  updateInstruction(
    profileId: string,
    instructionId: string,
    input: { content: string }
  ): Promise<void>;
  createSkill(
    profileId: string,
    input: { name: string; rawMarkdown: string }
  ): Promise<{ id: string }>;
  updateSkill(profileId: string, skillId: string, input: { rawMarkdown: string }): Promise<void>;
  deleteSkill(profileId: string, skillId: string): Promise<void>;
  syncSkills(profileId: string, plan: KFactorySkillSyncPlan): Promise<KFactorySkillSyncResult>;
};

function isPreconditionFailed(error: unknown): boolean {
  return error instanceof TRPCError && error.code === 'PRECONDITION_FAILED';
}

function isNotFound(error: unknown): boolean {
  return error instanceof TRPCError && error.code === 'NOT_FOUND';
}

export function createCloudProfileStore(input: {
  db: WorkerDb;
  ownerId: string;
  encryption: SecretEncryption;
}): KFactoryProfileStore {
  const owner: ProfileOwner = { type: 'user', id: input.ownerId };

  async function lookupPersonalProfile(profileId: string): Promise<KFactoryProfileLookup> {
    const [profile] = await input.db
      .select({
        id: agent_environment_profiles.id,
        name: agent_environment_profiles.name,
        ownedByUserId: agent_environment_profiles.owned_by_user_id,
        ownedByOrganizationId: agent_environment_profiles.owned_by_organization_id,
      })
      .from(agent_environment_profiles)
      .where(eq(agent_environment_profiles.id, profileId))
      .limit(1);
    if (!profile) return { status: 'missing' };
    if (profile.ownedByUserId === input.ownerId && profile.ownedByOrganizationId === null) {
      return { status: 'found', profile: { id: profile.id, name: profile.name } };
    }
    if (profile.ownedByOrganizationId !== null) return { status: 'organization' };
    return { status: 'missing' };
  }

  async function syncSkillsInTransaction(
    tx: Parameters<Parameters<WorkerDb['transaction']>[0]>[0],
    profileId: string,
    plan: KFactorySkillSyncPlan
  ): Promise<KFactorySkillSyncResult> {
    // Match the ordinary skill create lock: ownership, cap count and writes
    // are one serialized unit on the owning profile row.
    const [profile] = await tx
      .select({ id: agent_environment_profiles.id })
      .from(agent_environment_profiles)
      .where(
        and(
          eq(agent_environment_profiles.id, profileId),
          eq(agent_environment_profiles.owned_by_user_id, input.ownerId)
        )
      )
      .limit(1)
      .for('update');
    if (!profile) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Profile not found' });
    }

    const deleteIds = plan.deletes.map(item => item.skillId);
    const deletedRows: { id: string }[] =
      deleteIds.length === 0
        ? []
        : await tx
            .delete(agent_environment_profile_skills)
            .where(
              and(
                eq(agent_environment_profile_skills.profile_id, profileId),
                inArray(agent_environment_profile_skills.id, deleteIds)
              )
            )
            .returning({ id: agent_environment_profile_skills.id });
    const deletedIds = new Set(deletedRows.map(row => row.id));
    const deleteResults: KFactorySkillSyncDeleteResult[] = plan.deletes.map(item => ({
      ...item,
      status: deletedIds.has(item.skillId) ? 'deleted' : 'not_found',
    }));

    const updateIds = plan.updates.map(item => item.skillId);
    let updateResults: KFactorySkillSyncUpdateResult[] = [];
    if (updateIds.length > 0) {
      const branches = plan.updates.map(
        item =>
          sql`when ${agent_environment_profile_skills.id}::text = ${item.skillId} then ${item.rawMarkdown}`
      );
      const updatedRows = await tx
        .update(agent_environment_profile_skills)
        .set({
          raw_markdown: sql<string>`case ${sql.join(branches, sql` `)} else ${
            agent_environment_profile_skills.raw_markdown
          } end`,
        })
        .where(
          and(
            eq(agent_environment_profile_skills.profile_id, profileId),
            inArray(agent_environment_profile_skills.id, updateIds)
          )
        )
        .returning({ id: agent_environment_profile_skills.id });
      const updatedIds = new Set(updatedRows.map(row => row.id));
      updateResults = plan.updates.map(item => ({
        ...item,
        status: updatedIds.has(item.skillId) ? 'updated' : 'not_found',
      }));
    }

    let createResults: KFactorySkillSyncCreateResult[] = [];
    if (plan.creates.length > 0) {
      // Deletions have already run in this transaction, so the recount sees
      // the actual remaining headroom even if another writer changed the
      // profile after planning.
      const [countRow] = await tx
        .select({ n: count() })
        .from(agent_environment_profile_skills)
        .where(eq(agent_environment_profile_skills.profile_id, profileId));
      let remaining = Math.max(0, MAX_PROFILE_SKILLS - Number(countRow?.n ?? 0));
      const createStatuses: Array<KFactorySkillSyncCreateResult | undefined> = [];
      let cursor = 0;
      // Conflicting names do not consume profile capacity, so keep filling
      // remaining headroom with later creates when a slice contains conflicts.
      while (cursor < plan.creates.length && remaining > 0) {
        const batch = plan.creates.slice(cursor, cursor + remaining);
        const batchStart = cursor;
        cursor += batch.length;
        const insertedRows: { id: string; name: string }[] = await tx
          .insert(agent_environment_profile_skills)
          .values(
            batch.map(item => ({
              profile_id: profileId,
              name: item.name,
              description: null,
              source_type: 'custom' as const,
              source_url: null,
              raw_markdown: item.rawMarkdown,
              files: {},
              enabled: true,
            }))
          )
          .onConflictDoNothing({
            target: [
              agent_environment_profile_skills.profile_id,
              agent_environment_profile_skills.name,
            ],
          })
          .returning({
            id: agent_environment_profile_skills.id,
            name: agent_environment_profile_skills.name,
          });
        const remainingById = new Map<string, string[]>();
        for (const row of insertedRows) {
          const ids = remainingById.get(row.name) ?? [];
          ids.push(row.id);
          remainingById.set(row.name, ids);
        }
        for (const [index, item] of batch.entries()) {
          const ids = remainingById.get(item.name);
          const id = ids?.shift();
          createStatuses[batchStart + index] =
            id === undefined ? { ...item, status: 'conflict' } : { ...item, status: 'created', id };
        }
        remaining -= insertedRows.length;
      }
      createResults = plan.creates.map((item, index) => {
        const result = createStatuses[index];
        return result ?? { ...item, status: 'limit_reached' };
      });
    }

    return { deletes: deleteResults, updates: updateResults, creates: createResults };
  }

  async function syncSkillsPerItem(
    profileId: string,
    plan: KFactorySkillSyncPlan
  ): Promise<KFactorySkillSyncResult> {
    const deleteResults: KFactorySkillSyncDeleteResult[] = [];
    for (const item of plan.deletes) {
      try {
        await deleteSkill(input.db, profileId, item.skillId, owner);
        deleteResults.push({ ...item, status: 'deleted' });
      } catch (error) {
        deleteResults.push({ ...item, status: isNotFound(error) ? 'not_found' : 'failed' });
      }
    }

    const updateResults: KFactorySkillSyncUpdateResult[] = [];
    for (const item of plan.updates) {
      try {
        await updateSkill(
          input.db,
          profileId,
          item.skillId,
          { rawMarkdown: item.rawMarkdown },
          owner
        );
        updateResults.push({ ...item, status: 'updated' });
      } catch (error) {
        updateResults.push({ ...item, status: isNotFound(error) ? 'not_found' : 'failed' });
      }
    }

    const createResults: KFactorySkillSyncCreateResult[] = [];
    for (const item of plan.creates) {
      try {
        const created = await createCustomSkill(
          input.db,
          profileId,
          { name: item.name, rawMarkdown: item.rawMarkdown },
          owner
        );
        createResults.push({ ...item, status: 'created', id: created.id });
      } catch (error) {
        if (isPreconditionFailed(error)) {
          createResults.push({ ...item, status: 'limit_reached' });
        } else if (isUniqueViolation(error)) {
          createResults.push({ ...item, status: 'conflict' });
        } else {
          createResults.push({ ...item, status: 'failed' });
        }
      }
    }

    return { deletes: deleteResults, updates: updateResults, creates: createResults };
  }

  async function syncSkills(
    profileId: string,
    plan: KFactorySkillSyncPlan
  ): Promise<KFactorySkillSyncResult> {
    if (plan.deletes.length === 0 && plan.updates.length === 0 && plan.creates.length === 0) {
      return emptyKFactorySkillSyncResult();
    }

    let callbackCompleted = false;
    try {
      return await input.db.transaction(async tx => {
        const result = await syncSkillsInTransaction(tx, profileId, plan);
        callbackCompleted = true;
        return result;
      });
    } catch (error) {
      if (!callbackCompleted) {
        // A failure inside the transaction callback is a confirmed rollback:
        // isolate row-specific failures with the per-skill interface.
        if (isNotFound(error)) throw error;
        return syncSkillsPerItem(profileId, plan);
      }
      // The commit outcome is ambiguous. Do not repeat the batch; report no
      // confirmed progress and let the caller's read-back verify reality.
      return {
        deletes: plan.deletes.map(item => ({ ...item, status: 'failed' as const })),
        updates: plan.updates.map(item => ({ ...item, status: 'failed' as const })),
        creates: plan.creates.map(item => ({ ...item, status: 'failed' as const })),
      };
    }
  }

  return {
    async findPersonalProfileByName(name) {
      const [profile] = await input.db
        .select({ id: agent_environment_profiles.id, name: agent_environment_profiles.name })
        .from(agent_environment_profiles)
        .where(
          and(
            eq(agent_environment_profiles.owned_by_user_id, input.ownerId),
            eq(agent_environment_profiles.name, name)
          )
        )
        .limit(1);
      return profile ?? null;
    },

    lookupPersonalProfile,

    async createPersonalProfile({ id, name }) {
      try {
        const result = await createProfileWithContent(
          input.db,
          input.encryption,
          owner,
          input.ownerId,
          { id, name }
        );
        return { status: 'created', profile: { id: result.id, name } };
      } catch (error) {
        if (isPreconditionFailed(error)) return { status: 'limit_reached' };
        if (isProfileNameUniqueConstraint(getUniqueViolationConstraint(error))) {
          return { status: 'name_conflict' };
        }
        if (isUniqueViolation(error)) {
          const existing = await lookupPersonalProfile(id);
          if (existing.status === 'found' && existing.profile.name === name) {
            return { status: 'created', profile: existing.profile };
          }
        }
        throw error;
      }
    },

    async listInstructions(profileId) {
      const instructions = await getProfileInstructions(input.db, profileId, owner);
      return instructions.map(({ id, name, content, enabled }) => ({
        id,
        name,
        content,
        enabled,
      }));
    },

    async listSkills(profileId) {
      const skills = await getProfileSkills(input.db, profileId, owner);
      return skills.map(({ id, name, sourceType, rawMarkdown, enabled }) => ({
        id,
        name,
        sourceType,
        rawMarkdown,
        enabled,
      }));
    },

    createInstruction(profileId, instruction) {
      return createInstruction(input.db, profileId, instruction, owner);
    },

    updateInstruction(profileId, instructionId, instruction) {
      return updateInstruction(input.db, profileId, instructionId, instruction, owner);
    },

    createSkill(profileId, skill) {
      return createCustomSkill(input.db, profileId, skill, owner);
    },

    updateSkill(profileId, skillId, skill) {
      return updateSkill(input.db, profileId, skillId, skill, owner);
    },

    deleteSkill(profileId, skillId) {
      return deleteSkill(input.db, profileId, skillId, owner);
    },

    syncSkills,
  };
}
