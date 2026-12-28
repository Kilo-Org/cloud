import { and, eq } from 'drizzle-orm';
import { agent_environment_profiles } from '@kilocode/db/schema';
import type { WorkerDb } from '@kilocode/db';
import { TRPCError } from '@trpc/server';
import {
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
};

function isPreconditionFailed(error: unknown): boolean {
  return error instanceof TRPCError && error.code === 'PRECONDITION_FAILED';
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
  };
}
