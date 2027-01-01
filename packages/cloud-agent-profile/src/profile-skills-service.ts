import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_skills,
  agent_environment_profiles,
  type AgentEnvironmentProfileSkill,
} from '@kilocode/db/schema';
import { and, eq, count } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import type { ProfileOwner, ProfileSkillResponse } from './types';
import {
  buildOwnershipCondition,
  lockProfileOwnership,
  verifyProfileOwnership,
} from './profile-utils';
import {
  MAX_PROFILE_SKILLS,
  MAX_SKILL_NAME_LENGTH,
  MAX_SKILL_MARKDOWN_LENGTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_COMPANION_FILES,
  MAX_SKILL_COMPANION_FILE_SIZE,
  MAX_SKILL_COMPANION_FILES_TOTAL,
  MAX_SKILL_COMPANION_PATH_LENGTH,
  skillNameSchema,
  skillFilesSchema,
  skillCustomInputSchema,
  skillUpdateInputSchema,
  parseSkillFrontmatter,
  type SkillCustomInput,
  type SkillUpdateInput,
} from './contracts/skills';
import { acceptedSkillCompanionFiles } from './contracts/skill-companion-files';
import { skillsShInputSchema, parseSkillsShSourceUrl, type SkillsShInput } from './skills-sh';

export {
  MAX_PROFILE_SKILLS,
  MAX_SKILL_NAME_LENGTH,
  MAX_SKILL_MARKDOWN_LENGTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_COMPANION_FILES,
  MAX_SKILL_COMPANION_FILE_SIZE,
  MAX_SKILL_COMPANION_FILES_TOTAL,
  MAX_SKILL_COMPANION_PATH_LENGTH,
  skillNameSchema,
  skillFilesSchema,
  skillCustomInputSchema,
  skillUpdateInputSchema,
  parseSkillFrontmatter,
  skillsShInputSchema,
};
export type { SkillCustomInput, SkillUpdateInput, SkillsShInput };

type SkillWriteTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

function toResponse(skill: AgentEnvironmentProfileSkill): ProfileSkillResponse {
  return {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    sourceType: skill.source_type,
    sourceUrl: skill.source_url,
    rawMarkdown: skill.raw_markdown,
    files: skill.files ?? {},
    enabled: skill.enabled,
    createdAt: skill.created_at,
    updatedAt: skill.updated_at,
  };
}

async function assertSkillLimit(tx: SkillWriteTransaction, profileId: string): Promise<void> {
  const [row] = await tx
    .select({ n: count() })
    .from(agent_environment_profile_skills)
    .where(eq(agent_environment_profile_skills.profile_id, profileId));
  if (Number(row.n) >= MAX_PROFILE_SKILLS) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `Profiles are limited to ${MAX_PROFILE_SKILLS} skills`,
    });
  }
}

async function insertSkill(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner,
  values: Omit<typeof agent_environment_profile_skills.$inferInsert, 'profile_id'>
): Promise<{ id: string }> {
  return await db.transaction(async tx => {
    // Lock the owning profile row so ownership, the cap count and the insert
    // are one serialized unit, keeping concurrent creates within the cap.
    await lockProfileOwnership(tx, profileId, owner);
    await assertSkillLimit(tx, profileId);

    const [row] = await tx
      .insert(agent_environment_profile_skills)
      .values({ profile_id: profileId, ...values })
      .returning({ id: agent_environment_profile_skills.id });

    return { id: row.id };
  });
}

async function fetchSkill(
  db: WorkerDb,
  skillId: string,
  profileId: string
): Promise<AgentEnvironmentProfileSkill> {
  const [skill] = await db
    .select()
    .from(agent_environment_profile_skills)
    .where(
      and(
        eq(agent_environment_profile_skills.id, skillId),
        eq(agent_environment_profile_skills.profile_id, profileId)
      )
    )
    .limit(1);
  if (!skill) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Skill not found' });
  }
  return skill;
}

/**
 * List all skills for a profile in name order.
 * Internal: no ownership check; used by `profile-service.getProfile`.
 */
export async function listSkillsForProfile(
  db: WorkerDb,
  profileId: string
): Promise<ProfileSkillResponse[]> {
  const skills = await db
    .select()
    .from(agent_environment_profile_skills)
    .where(eq(agent_environment_profile_skills.profile_id, profileId))
    .orderBy(agent_environment_profile_skills.name);
  return skills.map(toResponse);
}

/**
 * A profile's skills for a caller who holds the profile, ownership checked.
 * The profile editor's Skills screen renders these and nothing else the
 * profile carries.
 */
export async function getProfileSkills(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner
): Promise<ProfileSkillResponse[]> {
  const rows = await db
    .select({
      profileId: agent_environment_profiles.id,
      skill: agent_environment_profile_skills,
    })
    .from(agent_environment_profiles)
    .leftJoin(
      agent_environment_profile_skills,
      eq(agent_environment_profile_skills.profile_id, agent_environment_profiles.id)
    )
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .orderBy(agent_environment_profile_skills.name);

  if (rows.length === 0) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
  }

  const skills: ProfileSkillResponse[] = [];
  for (const row of rows) {
    if (row.skill === null) continue;
    skills.push(toResponse(row.skill));
  }
  return skills;
}

export async function createCustomSkill(
  db: WorkerDb,
  profileId: string,
  input: SkillCustomInput,
  owner: ProfileOwner
): Promise<{ id: string }> {
  return await insertSkill(db, profileId, owner, {
    name: input.name,
    description: input.description ?? null,
    source_type: 'custom',
    source_url: null,
    raw_markdown: input.rawMarkdown,
    files: input.files ?? {},
    enabled: input.enabled ?? true,
  });
}

export async function createSkillsShSkill(
  db: WorkerDb,
  profileId: string,
  input: SkillsShInput,
  owner: ProfileOwner
): Promise<{ id: string }> {
  return await insertSkill(db, profileId, owner, {
    name: input.source.skill,
    description: null,
    source_type: 'skills-sh',
    source_url: input.source.sourceUrl,
    raw_markdown: '',
    files: {},
    enabled: input.enabled ?? true,
  });
}

export async function updateSkill(
  db: WorkerDb,
  profileId: string,
  skillId: string,
  input: SkillUpdateInput,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);
  const existing = await fetchSkill(db, skillId, profileId);

  if (
    existing.source_type === 'skills-sh' &&
    (input.name !== undefined || input.rawMarkdown !== undefined || input.files !== undefined)
  ) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Skills.sh references cannot be modified; delete and re-add the skill instead',
    });
  }

  const updates: Partial<AgentEnvironmentProfileSkill> = {};
  if (input.name !== undefined) updates.name = input.name;
  if (input.description !== undefined) updates.description = input.description;
  if (input.rawMarkdown !== undefined) updates.raw_markdown = input.rawMarkdown;
  if (input.files !== undefined) updates.files = input.files;
  if (input.enabled !== undefined) updates.enabled = input.enabled;

  if (Object.keys(updates).length === 0) {
    return;
  }

  const updated = await db
    .update(agent_environment_profile_skills)
    .set(updates)
    .where(
      and(
        eq(agent_environment_profile_skills.id, skillId),
        eq(agent_environment_profile_skills.profile_id, profileId)
      )
    )
    .returning({ id: agent_environment_profile_skills.id });
  if (updated.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Skill not found' });
  }
}

export async function deleteSkill(
  db: WorkerDb,
  profileId: string,
  skillId: string,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);
  const deleted = await db
    .delete(agent_environment_profile_skills)
    .where(
      and(
        eq(agent_environment_profile_skills.id, skillId),
        eq(agent_environment_profile_skills.profile_id, profileId)
      )
    )
    .returning({ id: agent_environment_profile_skills.id });
  if (deleted.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Skill not found' });
  }
}

export async function setSkillEnabled(
  db: WorkerDb,
  profileId: string,
  skillId: string,
  enabled: boolean,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);
  const updated = await db
    .update(agent_environment_profile_skills)
    .set({ enabled })
    .where(
      and(
        eq(agent_environment_profile_skills.id, skillId),
        eq(agent_environment_profile_skills.profile_id, profileId)
      )
    )
    .returning({ id: agent_environment_profile_skills.id });
  if (updated.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Skill not found' });
  }
}

/**
 * Shape used for session materialization. Only enabled skills are returned.
 * Custom and marketplace skills carry their bundle; skills.sh references carry
 * only the validated `owner/repo` source and are installed during setup.
 * Internal: no ownership check.
 */
export type SkillForSession =
  | {
      name: string;
      rawMarkdown: string;
      files: Record<string, string>;
    }
  | {
      name: string;
      source: string;
    };

export async function getSkillsForSession(
  db: WorkerDb,
  profileId: string
): Promise<SkillForSession[]> {
  const skills = await db
    .select({
      name: agent_environment_profile_skills.name,
      sourceType: agent_environment_profile_skills.source_type,
      sourceUrl: agent_environment_profile_skills.source_url,
      rawMarkdown: agent_environment_profile_skills.raw_markdown,
      files: agent_environment_profile_skills.files,
    })
    .from(agent_environment_profile_skills)
    .where(
      and(
        eq(agent_environment_profile_skills.profile_id, profileId),
        eq(agent_environment_profile_skills.enabled, true)
      )
    )
    .orderBy(agent_environment_profile_skills.name);

  return skills.map(skill => {
    if (skill.sourceType === 'skills-sh') {
      const parsed = skill.sourceUrl ? parseSkillsShSourceUrl(skill.sourceUrl) : null;
      if (!parsed || parsed.skill !== skill.name) {
        throw new Error(`Skill '${skill.name}' does not match its skills.sh source URL`);
      }
      return { name: skill.name, source: parsed.ownerRepo };
    }
    return {
      name: skill.name,
      rawMarkdown: skill.rawMarkdown,
      // Stored rows keep their accepted entries; entries outside the path rule
      // are dropped.
      files: acceptedSkillCompanionFiles(skill.files ?? {}),
    };
  });
}
