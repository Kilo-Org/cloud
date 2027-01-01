import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_agents,
  agent_environment_profile_skills,
  agent_environment_profile_kilo_commands,
  agent_environment_profile_instructions,
} from '@kilocode/db/schema';
import { StoredAgentConfigSchema } from '@kilocode/db/schema-types';
import { eq, max, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { MAX_PROFILE_AGENTS } from './contracts/agents';
import { MAX_PROFILE_KILO_COMMANDS } from './contracts/kilo-commands';
import { MAX_PROFILE_SKILLS } from './contracts/skills';
import {
  MAX_IMPORT_DIFF_CHANGES,
  MAX_IMPORT_DIFF_DEPTH,
  MAX_IMPORT_DIFF_PATH_LENGTH,
} from './import/limits';
import { MAX_IMPORT_INSTRUCTIONS } from './import/instructions';
import { importItemId } from './import/selection';
import { listAgentsForProfile } from './profile-agents-service';
import { listSkillsForProfile } from './profile-skills-service';
import { listKiloCommandsForProfile } from './profile-kilo-commands-service';
import { listInstructionsForProfile } from './profile-instructions-service';
import { lockProfileOwnership, verifyProfileOwnership } from './profile-utils';
import type {
  ProfileAgentResponse,
  ProfileInstructionResponse,
  ProfileKiloCommandResponse,
  ProfileOwner,
  ProfileSkillResponse,
} from './types';
import {
  IMPORT_ISSUE_CATEGORIES,
  IMPORT_ISSUE_CODES,
  type ImportCategory,
  type ImportedAgent,
  type ImportedInstruction,
  type ImportedKiloCommand,
  type ImportedSkill,
  type ImportIssue,
  type ImportPreview,
  type ParsedLocalConfig,
} from './import/types';

/**
 * Canonical post-import shapes. Apply writes exactly these values and preview
 * compares them against the stored rows normalized the same way, so the
 * defaults apply injects (activation, custom skill source) are visible in the
 * diff instead of being silently overwritten. Command order is not part of the
 * shape: apply keeps an existing command's position and appends new ones.
 */
export type PostImportAgent = z.infer<typeof postImportAgentSchema>;

export type PostImportKiloCommand = {
  name: string;
  description: string | null;
  template: string;
  agent: string | null;
  model: string | null;
  subtask: boolean;
  enabled: boolean;
};

export type PostImportSkill = {
  name: string;
  description: string | null;
  rawMarkdown: string;
  files: Record<string, string>;
  enabled: boolean;
  sourceType: 'marketplace' | 'custom' | 'skills-sh';
  sourceUrl: string | null;
};

export type PostImportInstruction = {
  name: string;
  content: string;
  enabled: boolean;
};

/** One field-level difference between the stored item and the imported item. */
export type ImportFieldChange = {
  /** Dotted path inside the item, for example `config.prompt` or `model`. */
  field: string;
  before: unknown;
  after: unknown;
};

/** Items that already exist on the profile, keyed by slug/name. */
export type ImportChangedItem<T> = {
  id: string;
  before: T;
  after: T;
  changes: ImportFieldChange[];
};

/**
 * Importable definitions that would change the profile. Definitions identical
 * to the stored row are omitted, and cloud-only rows are not listed because
 * import never deletes them.
 */
export type ImportCategoryPreview<T> = {
  added: Array<{ id: string; item: T }>;
  changed: ImportChangedItem<T>[];
};

/**
 * Advisory diff of one parsed archive against the profile's current contents.
 * Comparison uses the post-import contract on both sides, so `before` is the
 * stored item normalized to the same shape apply will write.
 */
export type ConfigImportPreview = {
  agents: ImportCategoryPreview<PostImportAgent>;
  commands: ImportCategoryPreview<PostImportKiloCommand>;
  skills: ImportCategoryPreview<PostImportSkill>;
  instructions: ImportCategoryPreview<PostImportInstruction>;
  issues: ImportIssue[];
};

export const importFieldChangeSchema = z.object({
  field: z.string(),
  before: z.any(),
  after: z.any(),
});

export const postImportAgentSchema = z.object({
  slug: z.string(),
  name: z.string(),
  config: StoredAgentConfigSchema,
});

export const postImportKiloCommandSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  template: z.string(),
  agent: z.string().nullable(),
  model: z.string().nullable(),
  subtask: z.boolean(),
  enabled: z.boolean(),
});

export const postImportSkillSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  rawMarkdown: z.string(),
  files: z.record(z.string(), z.string()),
  enabled: z.boolean(),
  sourceType: z.enum(['marketplace', 'custom', 'skills-sh']),
  sourceUrl: z.string().nullable(),
});

export const postImportInstructionSchema = z.object({
  name: z.string(),
  content: z.string(),
  enabled: z.boolean(),
});

export const importIssueSchema = z.object({
  severity: z.enum(['error', 'warning']),
  code: z.enum(IMPORT_ISSUE_CODES),
  category: z.enum(IMPORT_ISSUE_CATEGORIES),
  path: z.string().nullable(),
  field: z.string().nullable(),
  message: z.string(),
});

export function importCategoryPreviewSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    added: z.array(z.object({ id: z.string(), item })),
    changed: z.array(
      z.object({
        id: z.string(),
        before: item,
        after: item,
        changes: z.array(importFieldChangeSchema),
      })
    ),
  });
}

export const configImportPreviewSchema = z.object({
  agents: importCategoryPreviewSchema(postImportAgentSchema),
  commands: importCategoryPreviewSchema(postImportKiloCommandSchema),
  skills: importCategoryPreviewSchema(postImportSkillSchema),
  instructions: importCategoryPreviewSchema(postImportInstructionSchema),
  issues: z.array(importIssueSchema),
});

type ImportTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

const PROFILE_CAPS: Record<ImportCategory, number> = {
  agents: MAX_PROFILE_AGENTS,
  commands: MAX_PROFILE_KILO_COMMANDS,
  skills: MAX_PROFILE_SKILLS,
  instructions: MAX_IMPORT_INSTRUCTIONS,
};

/** Queries run in sequence: one transaction owns one connection. */
async function readStoredIdentities(
  tx: ImportTransaction,
  profileId: string,
  categories: readonly ImportCategory[]
): Promise<Record<ImportCategory, string[]>> {
  const stored: Record<ImportCategory, string[]> = {
    agents: [],
    commands: [],
    skills: [],
    instructions: [],
  };
  for (const category of categories) {
    let rows: Array<{ id: string }> = [];
    switch (category) {
      case 'agents':
        rows = await tx
          .select({ id: agent_environment_profile_agents.slug })
          .from(agent_environment_profile_agents)
          .where(eq(agent_environment_profile_agents.profile_id, profileId));
        break;
      case 'commands':
        rows = await tx
          .select({ id: agent_environment_profile_kilo_commands.name })
          .from(agent_environment_profile_kilo_commands)
          .where(eq(agent_environment_profile_kilo_commands.profile_id, profileId));
        break;
      case 'skills':
        rows = await tx
          .select({ id: agent_environment_profile_skills.name })
          .from(agent_environment_profile_skills)
          .where(eq(agent_environment_profile_skills.profile_id, profileId));
        break;
      case 'instructions':
        rows = await tx
          .select({ id: agent_environment_profile_instructions.name })
          .from(agent_environment_profile_instructions)
          .where(eq(agent_environment_profile_instructions.profile_id, profileId));
        break;
    }
    stored[category] = rows.map(row => row.id);
  }
  return stored;
}

/** Caps apply to the profile after import: stored rows plus the new identities. */
async function assertWithinCaps(
  tx: ImportTransaction,
  profileId: string,
  parsed: ParsedLocalConfig
): Promise<void> {
  const categories = (Object.keys(PROFILE_CAPS) as ImportCategory[]).filter(
    category => parsed[category].length > 0
  );
  if (categories.length === 0) return;
  const stored = await readStoredIdentities(tx, profileId, categories);
  for (const category of categories) {
    const total = new Set([...stored[category], ...parsed[category].map(importItemId)]).size;
    const limit = PROFILE_CAPS[category];
    if (total > limit) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `Import would leave ${total} ${category} on this profile, over the ${limit} ${category} limit; select fewer ${category}`,
      });
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function valuesEqual(a: unknown, b: unknown): boolean {
  const stack: Array<[unknown, unknown]> = [[a, b]];
  while (stack.length > 0) {
    const pair = stack.pop();
    if (pair === undefined) continue;
    const [left, right] = pair;
    if (left === right) continue;
    if (isPlainObject(left) && isPlainObject(right)) {
      const leftKeys = Object.keys(left);
      if (leftKeys.length !== Object.keys(right).length) return false;
      for (const key of leftKeys) {
        if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
        stack.push([left[key], right[key]]);
      }
      continue;
    }
    if (Array.isArray(left) && Array.isArray(right)) {
      if (left.length !== right.length) return false;
      for (let index = 0; index < left.length; index += 1) {
        stack.push([left[index], right[index]]);
      }
      continue;
    }
    return false;
  }
  return true;
}

function fieldPathHash(path: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
}

function boundedFieldPath(path: string): string {
  if (path.length <= MAX_IMPORT_DIFF_PATH_LENGTH) return path;
  const suffix = `…${fieldPathHash(path)}`;
  const prefixLength = Math.max(0, MAX_IMPORT_DIFF_PATH_LENGTH - suffix.length);
  return `${path.slice(0, prefixLength)}${suffix}`;
}

function collectFieldChangesAtDepth(
  before: unknown,
  after: unknown,
  path: string,
  depth: number,
  changes: ImportFieldChange[]
): void {
  if (changes.length >= MAX_IMPORT_DIFF_CHANGES) return;
  if (before === after) return;

  const canDescend =
    depth < MAX_IMPORT_DIFF_DEPTH &&
    path.length < MAX_IMPORT_DIFF_PATH_LENGTH &&
    isPlainObject(before) &&
    isPlainObject(after);

  if (!canDescend) {
    if (!valuesEqual(before, after)) {
      changes.push({ field: boundedFieldPath(path), before: before ?? null, after: after ?? null });
    }
    return;
  }

  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (changes.length >= MAX_IMPORT_DIFF_CHANGES) return;
    const childPath = path ? `${path}.${key}` : key;
    if (childPath.length > MAX_IMPORT_DIFF_PATH_LENGTH) {
      if (!valuesEqual(before[key], after[key])) {
        changes.push({
          field: boundedFieldPath(childPath),
          before: before[key] ?? null,
          after: after[key] ?? null,
        });
        if (changes.length >= MAX_IMPORT_DIFF_CHANGES) return;
      }
      continue;
    }
    collectFieldChangesAtDepth(before[key], after[key], childPath, depth + 1, changes);
  }
}

/**
 * Collect field-level changes between two normalized profile items. Descends
 * only into plain-object pairs, compares leaves and depth/path cutoffs with an
 * iterative equality walk, and caps depth, field path length, and total
 * emitted changes per item.
 */
export function collectFieldChanges(
  before: unknown,
  after: unknown,
  path: string,
  changes: ImportFieldChange[]
): void {
  collectFieldChangesAtDepth(before, after, path, 0, changes);
}

function buildCategoryPreview<TCurrent, TImported, TCanonical>(
  current: TCurrent[],
  imported: TImported[],
  identity: (item: TCurrent | TImported) => string,
  normalizeCurrent: (item: TCurrent) => TCanonical,
  normalizeImported: (item: TImported) => TCanonical
): ImportCategoryPreview<TCanonical> {
  const currentById = new Map(current.map(item => [identity(item), item]));
  const added: Array<{ id: string; item: TCanonical }> = [];
  const changed: ImportChangedItem<TCanonical>[] = [];

  for (const importedItem of imported) {
    const id = identity(importedItem);
    const after = normalizeImported(importedItem);
    const currentItem = currentById.get(id);
    if (currentItem === undefined) {
      added.push({ id, item: after });
      continue;
    }
    const before = normalizeCurrent(currentItem);
    const changes: ImportFieldChange[] = [];
    collectFieldChanges(before, after, '', changes);
    if (changes.length > 0) changed.push({ id, before, after, changes });
  }

  return { added, changed };
}

function importedAgentToPostImport(agent: ImportedAgent): PostImportAgent {
  return agent;
}

function storedAgentToPostImport(agent: ProfileAgentResponse): PostImportAgent {
  return {
    slug: agent.slug,
    name: agent.name,
    config: StoredAgentConfigSchema.parse(agent.config),
  };
}

function importedCommandToPostImport(command: ImportedKiloCommand): PostImportKiloCommand {
  return {
    name: command.name,
    description: command.description ?? null,
    template: command.template,
    agent: command.agent ?? null,
    model: command.model ?? null,
    subtask: command.subtask ?? false,
    enabled: true,
  };
}

function storedCommandToPostImport(command: ProfileKiloCommandResponse): PostImportKiloCommand {
  return {
    name: command.name,
    description: command.description ?? null,
    template: command.template,
    agent: command.agent ?? null,
    model: command.model ?? null,
    subtask: command.subtask,
    enabled: command.enabled,
  };
}

function importedSkillToPostImport(skill: ImportedSkill): PostImportSkill {
  return {
    name: skill.name,
    description: skill.description ?? null,
    rawMarkdown: skill.rawMarkdown,
    files: skill.files ?? {},
    enabled: true,
    sourceType: 'custom',
    sourceUrl: null,
  };
}

function storedSkillToPostImport(skill: ProfileSkillResponse): PostImportSkill {
  return {
    name: skill.name,
    description: skill.description ?? null,
    rawMarkdown: skill.rawMarkdown,
    files: skill.files ?? {},
    enabled: skill.enabled,
    sourceType: skill.sourceType,
    sourceUrl: skill.sourceUrl,
  };
}

function importedInstructionToPostImport(instruction: ImportedInstruction): PostImportInstruction {
  return { name: instruction.name, content: instruction.content, enabled: true };
}

function storedInstructionToPostImport(
  instruction: ProfileInstructionResponse
): PostImportInstruction {
  return {
    name: instruction.name,
    content: instruction.content,
    enabled: instruction.enabled,
  };
}

/**
 * Diff one parsed archive against the profile's current contents. Writes
 * nothing; apply re-parses the archive and imports the selected definitions.
 */
export async function buildImportPreview(
  db: WorkerDb,
  profileId: string,
  preview: ImportPreview,
  owner: ProfileOwner
): Promise<ConfigImportPreview> {
  await verifyProfileOwnership(db, profileId, owner);

  const [agents, commands, skills, instructions] = await Promise.all([
    listAgentsForProfile(db, profileId),
    listKiloCommandsForProfile(db, profileId),
    listSkillsForProfile(db, profileId),
    listInstructionsForProfile(db, profileId),
  ]);

  return {
    agents: buildCategoryPreview(
      agents,
      preview.config.agents,
      item => item.slug,
      storedAgentToPostImport,
      importedAgentToPostImport
    ),
    commands: buildCategoryPreview(
      commands,
      preview.config.commands,
      item => item.name,
      storedCommandToPostImport,
      importedCommandToPostImport
    ),
    skills: buildCategoryPreview(
      skills,
      preview.config.skills,
      item => item.name,
      storedSkillToPostImport,
      importedSkillToPostImport
    ),
    instructions: buildCategoryPreview(
      instructions,
      preview.config.instructions,
      item => item.name,
      storedInstructionToPostImport,
      importedInstructionToPostImport
    ),
    issues: preview.issues,
  };
}

async function upsertAgents(
  tx: ImportTransaction,
  profileId: string,
  agents: PostImportAgent[]
): Promise<void> {
  if (agents.length === 0) return;
  await tx
    .insert(agent_environment_profile_agents)
    .values(
      agents.map(agent => ({
        profile_id: profileId,
        slug: agent.slug,
        name: agent.name,
        config: agent.config,
      }))
    )
    .onConflictDoUpdate({
      target: [agent_environment_profile_agents.profile_id, agent_environment_profile_agents.slug],
      set: {
        name: sql`excluded.name`,
        config: sql`excluded.config`,
        updated_at: sql`now()`,
      },
    });
}

/** New commands are appended in archive order; existing commands keep their position. */
async function upsertCommands(
  tx: ImportTransaction,
  profileId: string,
  commands: PostImportKiloCommand[]
): Promise<void> {
  if (commands.length === 0) return;
  const [{ lastSortOrder }] = await tx
    .select({ lastSortOrder: max(agent_environment_profile_kilo_commands.sort_order) })
    .from(agent_environment_profile_kilo_commands)
    .where(eq(agent_environment_profile_kilo_commands.profile_id, profileId));
  const firstSortOrder = (lastSortOrder ?? -1) + 1;
  await tx
    .insert(agent_environment_profile_kilo_commands)
    .values(
      commands.map((command, index) => ({
        profile_id: profileId,
        name: command.name,
        description: command.description,
        template: command.template,
        agent: command.agent,
        model: command.model,
        subtask: command.subtask,
        enabled: command.enabled,
        sort_order: firstSortOrder + index,
      }))
    )
    .onConflictDoUpdate({
      target: [
        agent_environment_profile_kilo_commands.profile_id,
        agent_environment_profile_kilo_commands.name,
      ],
      set: {
        description: sql`excluded.description`,
        template: sql`excluded.template`,
        agent: sql`excluded.agent`,
        model: sql`excluded.model`,
        subtask: sql`excluded.subtask`,
        enabled: sql`excluded.enabled`,
        updated_at: sql`now()`,
      },
    });
}

async function upsertSkills(
  tx: ImportTransaction,
  profileId: string,
  skills: PostImportSkill[]
): Promise<void> {
  if (skills.length === 0) return;
  await tx
    .insert(agent_environment_profile_skills)
    .values(
      skills.map(skill => ({
        profile_id: profileId,
        name: skill.name,
        description: skill.description,
        source_type: skill.sourceType,
        source_url: skill.sourceUrl,
        raw_markdown: skill.rawMarkdown,
        files: skill.files,
        enabled: skill.enabled,
      }))
    )
    .onConflictDoUpdate({
      target: [agent_environment_profile_skills.profile_id, agent_environment_profile_skills.name],
      set: {
        description: sql`excluded.description`,
        source_type: sql`excluded.source_type`,
        source_url: sql`excluded.source_url`,
        raw_markdown: sql`excluded.raw_markdown`,
        files: sql`excluded.files`,
        enabled: sql`excluded.enabled`,
        updated_at: sql`now()`,
      },
    });
}

async function upsertInstructions(
  tx: ImportTransaction,
  profileId: string,
  instructions: PostImportInstruction[]
): Promise<void> {
  if (instructions.length === 0) return;
  await tx
    .insert(agent_environment_profile_instructions)
    .values(
      instructions.map(instruction => ({
        profile_id: profileId,
        name: instruction.name,
        content: instruction.content,
        enabled: instruction.enabled,
      }))
    )
    .onConflictDoUpdate({
      target: [
        agent_environment_profile_instructions.profile_id,
        agent_environment_profile_instructions.name,
      ],
      set: {
        content: sql`excluded.content`,
        enabled: sql`excluded.enabled`,
        updated_at: sql`now()`,
      },
    });
}

/**
 * Upsert the selected definitions in one transaction. Present definitions are
 * updated in place (so they keep their row ids), definitions not in `parsed`
 * are left untouched, and vars, setup commands, and MCP servers are not
 * changed. The parent profile row is locked first so concurrent imports on one
 * profile serialize and cannot each pass the cap check and together exceed it.
 */
export async function applyImport(
  db: WorkerDb,
  profileId: string,
  parsed: ParsedLocalConfig,
  owner: ProfileOwner
): Promise<void> {
  const commands = parsed.commands.map(importedCommandToPostImport);
  const skills = parsed.skills.map(importedSkillToPostImport);
  const instructions = parsed.instructions.map(importedInstructionToPostImport);

  await db.transaction(async tx => {
    await lockProfileOwnership(tx, profileId, owner);

    await assertWithinCaps(tx, profileId, parsed);

    await upsertAgents(tx, profileId, parsed.agents);
    await upsertCommands(tx, profileId, commands);
    await upsertSkills(tx, profileId, skills);
    await upsertInstructions(tx, profileId, instructions);
  });
}
