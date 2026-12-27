import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  assertKFactoryContentReady,
  discardPendingKFactoryContent,
  publishKFactoryContent,
  stageKFactoryContentBatch,
} from './content';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase } from './database';
import {
  checkKFactoryIdempotentWrite,
  runKFactoryIdempotentWrite,
  type KFactoryIdempotentWriteResult,
} from './idempotency';
import { resolveKFactoryActorUserId } from './actor';
import { appendKFactoryJournalEntry } from './journal';
import {
  configurationRevisionSkills,
  configurationRevisions,
  configurations,
  contentVersions,
} from './schema';
import {
  canonicalizeKFactoryWorkflowDefinition,
  kfactoryWorkflowDefinitionSchema,
  resolveKFactoryWorkflowDefinition,
  type KFactoryWorkflowDefinition,
} from './workflows';

export const MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES = 2 * 1024 * 1024;
export const MAX_KFACTORY_CONFIGURATION_REQUEST_TEXT_CHARS = 500_000;
export const MAX_KFACTORY_CONFIGURATION_PROMPT_CHARS = 100_000;
export const MAX_KFACTORY_CONFIGURATION_SKILLS = 50;
export const MAX_KFACTORY_CONFIGURATION_SKILL_NAME_CHARS = 100;
export const MAX_KFACTORY_CONFIGURATION_SKILL_TEXT_CHARS = 100_000;

export const KFACTORY_STARTER_PROMPT = [
  'You are the orchestrator for a private Software Factory planning workspace.',
  '',
  'Clarify goals, constraints, assumptions and tradeoffs before proposing work. Record accepted decisions, rationale and open questions in the task PRD, and confirm the proposed direction before saving milestones.',
  '',
  'Structure milestones with plans, exit criteria and work units whose dependencies form a branching tree, not a flat queue. Keep later milestones as outlines until their detail is validated.',
  '',
  "Save drafts only when asked. Preview edits before applying them, respect the task's pinned configuration revision and machine version, and repin only on the owner's explicit direction.",
  '',
  'Keep the owner in control: ask before connecting or publishing profile content, and never treat a saved revision, checklist change or finished run as authorization to deliver or execute work.',
  '',
  "Call the KFactory API only with supported human authentication and the explicitly selected workspace scope. Send X-KiloCode-OrganizationId explicitly for organization workspaces (omitting it selects Personal) on every call, page, download and retry. Never ask the owner to paste credentials, tokens or secrets into prompts, files or chat, and never claim access to another owner's data.",
].join('\n');

const skillNameSchema = z
  .string()
  .min(1)
  .max(MAX_KFACTORY_CONFIGURATION_SKILL_NAME_CHARS)
  .regex(
    /^[a-z0-9][a-z0-9-]*$/,
    'Skill name must be lowercase, start with a letter or digit, and contain only letters, digits, and dashes'
  );

const skillTextSchema = z.string().min(1).max(MAX_KFACTORY_CONFIGURATION_SKILL_TEXT_CHARS);

export const kfactoryConfigurationSkillSchema = z
  .object({ name: skillNameSchema, text: skillTextSchema })
  .strict();
export type KFactoryConfigurationSkill = z.infer<typeof kfactoryConfigurationSkillSchema>;

export const createKFactoryConfigurationInputSchema = z
  .object({
    workflow: kfactoryWorkflowDefinitionSchema.optional(),
  })
  .strict();
export type CreateKFactoryConfigurationInput = z.infer<
  typeof createKFactoryConfigurationInputSchema
>;

export const updateKFactoryConfigurationInputSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    prompt: z.string().min(1).max(MAX_KFACTORY_CONFIGURATION_PROMPT_CHARS).optional(),
    skills: z
      .array(kfactoryConfigurationSkillSchema)
      .max(MAX_KFACTORY_CONFIGURATION_SKILLS)
      .optional(),
    workflow: kfactoryWorkflowDefinitionSchema.nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.prompt === undefined && value.skills === undefined && value.workflow === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: [],
        message: 'At least one of prompt, skills or workflow is required',
      });
      return;
    }
    const names = new Set<string>();
    for (const [index, skill] of (value.skills ?? []).entries()) {
      if (names.has(skill.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['skills', index, 'name'],
          message: 'Skill names must be unique',
        });
      }
      names.add(skill.name);
    }
    const providedTextChars =
      (value.prompt?.length ?? 0) +
      (value.skills ?? []).reduce((total, skill) => total + skill.text.length, 0);
    if (providedTextChars > MAX_KFACTORY_CONFIGURATION_REQUEST_TEXT_CHARS) {
      ctx.addIssue({
        code: 'custom',
        path: [],
        message: `Configuration text must be at most ${MAX_KFACTORY_CONFIGURATION_REQUEST_TEXT_CHARS} characters per request`,
      });
    }
  });
export type UpdateKFactoryConfigurationInput = z.infer<
  typeof updateKFactoryConfigurationInputSchema
>;

export const kfactoryConfigurationSummarySchema: z.ZodType<KFactoryConfigurationSummary> = z
  .object({
    id: z.uuid(),
    version: z.number().int().min(1),
    currentRevisionId: z.uuid(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export type KFactoryConfigurationSummary = {
  id: string;
  version: number;
  currentRevisionId: string;
  createdAt: string;
  updatedAt: string;
};

export const kfactoryConfigurationRevisionSchema: z.ZodType<KFactoryConfigurationRevision> = z
  .object({
    id: z.uuid(),
    configurationId: z.uuid(),
    version: z.number().int().min(1),
    createdAt: z.iso.datetime(),
    prompt: z.string().min(1),
    skills: z.array(kfactoryConfigurationSkillSchema),
    workflow: kfactoryWorkflowDefinitionSchema,
  })
  .strict();
export type KFactoryConfigurationRevision = {
  id: string;
  configurationId: string;
  version: number;
  createdAt: string;
  prompt: string;
  skills: KFactoryConfigurationSkill[];
  workflow: KFactoryWorkflowDefinition;
};

export type KFactoryConfigurationRevisionSummary = {
  id: string;
  configurationId: string;
  version: number;
  createdAt: string;
};

export type CreateKFactoryConfigurationResult =
  KFactoryIdempotentWriteResult<KFactoryConfigurationSummary>;
export type ReviseKFactoryConfigurationResult =
  | KFactoryIdempotentWriteResult<KFactoryConfigurationSummary>
  | { status: 'not_found' }
  | { status: 'stale_version' };

class KFactoryConfigurationStaleError extends Error {
  constructor() {
    super('KFactory configuration version is stale');
  }
}

type ConfigurationSummaryRow = {
  id: string;
  version: number;
  currentRevisionId: string;
  createdAt: Date;
  updatedAt: Date;
};

function toSummary(row: ConfigurationSummaryRow): KFactoryConfigurationSummary {
  return {
    id: row.id,
    version: row.version,
    currentRevisionId: row.currentRevisionId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const summaryColumns = {
  id: configurations.id,
  version: configurations.version,
  currentRevisionId: configurations.currentRevisionId,
  createdAt: configurations.createdAt,
  updatedAt: configurations.updatedAt,
};

function sortByName<T extends { name: string }>(items: readonly T[]): T[] {
  return [...items].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  );
}

export async function listKFactoryConfigurations(
  db: KFactoryDatabase,
  ownerId: string
): Promise<KFactoryConfigurationSummary[]> {
  const rows = await db
    .select(summaryColumns)
    .from(configurations)
    .where(eq(configurations.ownerId, ownerId))
    .orderBy(asc(configurations.createdAt), asc(configurations.id));
  return rows.map(toSummary);
}

export async function getKFactoryConfiguration(
  db: KFactoryDatabase,
  ownerId: string,
  configurationId: string
): Promise<KFactoryConfigurationSummary | null> {
  const [row] = await db
    .select(summaryColumns)
    .from(configurations)
    .where(and(eq(configurations.id, configurationId), eq(configurations.ownerId, ownerId)))
    .limit(1);
  return row ? toSummary(row) : null;
}

export async function listKFactoryConfigurationRevisions(
  db: KFactoryDatabase,
  ownerId: string,
  configurationId: string
): Promise<KFactoryConfigurationRevisionSummary[] | null> {
  const configuration = await getKFactoryConfiguration(db, ownerId, configurationId);
  if (!configuration) return null;
  const rows = await db
    .select({
      id: configurationRevisions.id,
      configurationId: configurationRevisions.configurationId,
      version: configurationRevisions.version,
      createdAt: configurationRevisions.createdAt,
    })
    .from(configurationRevisions)
    .where(eq(configurationRevisions.configurationId, configurationId))
    .orderBy(asc(configurationRevisions.version));
  return rows.map(row => ({
    id: row.id,
    configurationId: row.configurationId,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function createKFactoryConfiguration(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  input: {
    ownerId: string;
    actorUserId?: string;
    idempotencyKey: string;
    workflow?: KFactoryWorkflowDefinition;
  }
): Promise<CreateKFactoryConfigurationResult> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const scope = 'configurations.create';
  const workflow =
    input.workflow === undefined
      ? undefined
      : canonicalizeKFactoryWorkflowDefinition(
          kfactoryWorkflowDefinitionSchema.parse(input.workflow)
        );
  const request = workflow === undefined ? {} : { workflow };
  const preflight = await checkKFactoryIdempotentWrite({
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope,
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryConfigurationSummarySchema,
  });
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return preflight;

  const [promptContentId] = await stageKFactoryContentBatch(db, store, input.ownerId, [
    KFACTORY_STARTER_PROMPT,
  ]);
  if (!promptContentId) throw new Error('KFactory starter prompt was not staged');

  try {
    const result = await runKFactoryIdempotentWrite({
      db,
      ownerId: input.ownerId,
      actorId: actorUserId,
      scope,
      key: input.idempotencyKey,
      request,
      responseSchema: kfactoryConfigurationSummarySchema,
      storedResponseSchema: kfactoryConfigurationSummarySchema,
      write: async tx => {
        const configurationId = randomUUID();
        const revisionId = randomUUID();
        await publishKFactoryContent(tx, input.ownerId, promptContentId);
        const [configuration] = await tx
          .insert(configurations)
          .values({
            id: configurationId,
            ownerId: input.ownerId,
            version: 1,
            currentRevisionId: revisionId,
          })
          .returning(summaryColumns);
        if (!configuration) throw new Error('KFactory configuration was not created');
        await tx.insert(configurationRevisions).values({
          id: revisionId,
          configurationId,
          version: 1,
          promptContentId,
          workflow: workflow ?? null,
        });
        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: actorUserId },
          action: 'create_configuration',
          target: `configuration:${configurationId}`,
          outcome: 'accepted',
          configurationId,
          revisionId,
          version: 1,
        });
        return toSummary(configuration);
      },
    });
    if (result.status !== 'applied') {
      await discardPendingKFactoryContent(db, store, input.ownerId, [promptContentId]);
    }
    return result;
  } catch (error) {
    await discardPendingKFactoryContent(db, store, input.ownerId, [promptContentId]);
    throw error;
  }
}

async function loadConfigurationForEdit(
  db: KFactoryDatabase,
  ownerId: string,
  configurationId: string
): Promise<{
  version: number;
  currentRevision: {
    promptContentId: string;
    skills: Array<{ name: string; contentId: string }>;
    workflow: KFactoryWorkflowDefinition | null;
  };
} | null> {
  const [configuration] = await db
    .select({
      id: configurations.id,
      version: configurations.version,
      currentRevisionId: configurations.currentRevisionId,
    })
    .from(configurations)
    .where(and(eq(configurations.id, configurationId), eq(configurations.ownerId, ownerId)))
    .limit(1);
  if (!configuration) return null;

  const [revision] = await db
    .select({
      id: configurationRevisions.id,
      promptContentId: configurationRevisions.promptContentId,
      workflow: configurationRevisions.workflow,
    })
    .from(configurationRevisions)
    .where(
      and(
        eq(configurationRevisions.id, configuration.currentRevisionId),
        eq(configurationRevisions.configurationId, configuration.id)
      )
    )
    .limit(1);
  if (!revision) throw new Error('KFactory configuration revision is unavailable');

  const skills = await db
    .select({
      name: configurationRevisionSkills.name,
      contentId: configurationRevisionSkills.contentId,
    })
    .from(configurationRevisionSkills)
    .where(eq(configurationRevisionSkills.revisionId, revision.id))
    .orderBy(asc(configurationRevisionSkills.name));

  return {
    version: configuration.version,
    currentRevision: {
      promptContentId: revision.promptContentId,
      skills,
      workflow:
        revision.workflow === null
          ? null
          : kfactoryWorkflowDefinitionSchema.parse(revision.workflow),
    },
  };
}

export async function reviseKFactoryConfiguration(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  input: {
    ownerId: string;
    actorUserId?: string;
    configurationId: string;
    idempotencyKey: string;
    expectedVersion: number;
    prompt?: string;
    skills?: readonly KFactoryConfigurationSkill[];
    workflow?: KFactoryWorkflowDefinition | null;
  }
): Promise<ReviseKFactoryConfigurationResult> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const normalizedSkills =
    input.skills === undefined
      ? undefined
      : sortByName(input.skills).map(skill => ({ name: skill.name, text: skill.text }));
  const normalizedWorkflow =
    input.workflow === undefined
      ? undefined
      : input.workflow === null
        ? null
        : canonicalizeKFactoryWorkflowDefinition(
            kfactoryWorkflowDefinitionSchema.parse(input.workflow)
          );
  const request = {
    configurationId: input.configurationId,
    expectedVersion: input.expectedVersion,
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    ...(normalizedSkills !== undefined ? { skills: normalizedSkills } : {}),
    ...(normalizedWorkflow !== undefined ? { workflow: normalizedWorkflow } : {}),
  };
  const scope = 'configurations.revise';
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope,
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryConfigurationSummarySchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return preflight;

  const current = await loadConfigurationForEdit(db, input.ownerId, input.configurationId);
  if (!current) return { status: 'not_found' };
  if (current.version !== input.expectedVersion) {
    const recheck = await checkKFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed') return recheck;
    if (recheck.status === 'conflict') return recheck;
    return { status: 'stale_version' };
  }

  const textsToStage = [
    ...(input.prompt !== undefined ? [input.prompt] : []),
    ...(normalizedSkills ?? []).map(skill => skill.text),
  ];
  const stagedIds = await stageKFactoryContentBatch(db, store, input.ownerId, textsToStage);
  const newContentIds: string[] = [];
  const reusedContentIds: string[] = [];
  let stagedOffset = 0;
  let promptContentId = current.currentRevision.promptContentId;
  if (input.prompt !== undefined) {
    const stagedPromptContentId = stagedIds[stagedOffset++];
    if (!stagedPromptContentId) throw new Error('KFactory prompt was not staged');
    promptContentId = stagedPromptContentId;
    newContentIds.push(stagedPromptContentId);
  } else {
    reusedContentIds.push(promptContentId);
  }

  let skillContentRows: Array<{ name: string; contentId: string }>;
  if (normalizedSkills !== undefined) {
    skillContentRows = [];
    for (const skill of normalizedSkills) {
      const contentId = stagedIds[stagedOffset++];
      if (!contentId) throw new Error('KFactory skill was not staged');
      newContentIds.push(contentId);
      skillContentRows.push({ name: skill.name, contentId });
    }
  } else {
    skillContentRows = current.currentRevision.skills;
    for (const skill of skillContentRows) reusedContentIds.push(skill.contentId);
  }
  const nextWorkflow =
    normalizedWorkflow !== undefined ? normalizedWorkflow : current.currentRevision.workflow;

  try {
    const result = await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryConfigurationSummarySchema,
      write: async tx => {
        const nextVersion = input.expectedVersion + 1;
        const revisionId = randomUUID();
        const [updated] = await tx
          .update(configurations)
          .set({
            version: nextVersion,
            currentRevisionId: revisionId,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(configurations.id, input.configurationId),
              eq(configurations.ownerId, input.ownerId),
              eq(configurations.version, input.expectedVersion)
            )
          )
          .returning(summaryColumns);
        if (!updated) throw new KFactoryConfigurationStaleError();

        for (const contentId of newContentIds) {
          await publishKFactoryContent(tx, input.ownerId, contentId);
        }
        for (const contentId of reusedContentIds) {
          await assertKFactoryContentReady(tx, input.ownerId, contentId);
        }
        await tx.insert(configurationRevisions).values({
          id: revisionId,
          configurationId: input.configurationId,
          version: nextVersion,
          promptContentId,
          workflow: nextWorkflow,
        });
        if (skillContentRows.length > 0) {
          await tx.insert(configurationRevisionSkills).values(
            skillContentRows.map(row => ({
              revisionId,
              name: row.name,
              contentId: row.contentId,
            }))
          );
        }
        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: actorUserId },
          action: 'revise_configuration',
          target: `configuration:${input.configurationId}`,
          outcome: 'accepted',
          configurationId: input.configurationId,
          revisionId,
          version: nextVersion,
        });
        return toSummary(updated);
      },
    });
    if (result.status !== 'applied') {
      await discardPendingKFactoryContent(db, store, input.ownerId, newContentIds);
    }
    return result;
  } catch (error) {
    await discardPendingKFactoryContent(db, store, input.ownerId, newContentIds);
    if (error instanceof KFactoryConfigurationStaleError) return { status: 'stale_version' };
    throw error;
  }
}

export async function readKFactoryConfigurationRevision(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  configurationId: string,
  revisionId: string
): Promise<KFactoryConfigurationRevision | null> {
  const [revision] = await db
    .select({
      id: configurationRevisions.id,
      configurationId: configurationRevisions.configurationId,
      version: configurationRevisions.version,
      promptContentId: configurationRevisions.promptContentId,
      workflow: configurationRevisions.workflow,
      createdAt: configurationRevisions.createdAt,
    })
    .from(configurationRevisions)
    .innerJoin(configurations, eq(configurations.id, configurationRevisions.configurationId))
    .where(
      and(
        eq(configurationRevisions.id, revisionId),
        eq(configurationRevisions.configurationId, configurationId),
        eq(configurations.ownerId, ownerId)
      )
    )
    .limit(1);
  if (!revision) return null;

  const skills = sortByName(
    await db
      .select({
        name: configurationRevisionSkills.name,
        contentId: configurationRevisionSkills.contentId,
      })
      .from(configurationRevisionSkills)
      .where(eq(configurationRevisionSkills.revisionId, revision.id))
      .orderBy(asc(configurationRevisionSkills.name))
  );
  const contentIds = [
    ...new Set([revision.promptContentId, ...skills.map(skill => skill.contentId)]),
  ];
  const versions = await db
    .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
    .from(contentVersions)
    .where(
      and(
        inArray(contentVersions.id, contentIds),
        eq(contentVersions.ownerId, ownerId),
        eq(contentVersions.state, 'ready')
      )
    );
  if (versions.length !== contentIds.length) {
    throw new Error('KFactory configuration content is unavailable');
  }
  const keyById = new Map(versions.map(version => [version.id, version.objectKey]));
  const textEntries = await Promise.all(
    contentIds.map(async id => {
      const objectKey = keyById.get(id);
      if (!objectKey) throw new Error('KFactory configuration content is unavailable');
      const stream = await store.get(objectKey);
      if (!stream) throw new Error('KFactory configuration content is unavailable');
      return [id, await new Response(stream).text()] as const;
    })
  );
  const textById = new Map(textEntries);
  const prompt = textById.get(revision.promptContentId);
  if (prompt === undefined) throw new Error('KFactory configuration content is unavailable');

  return {
    id: revision.id,
    configurationId: revision.configurationId,
    version: revision.version,
    createdAt: revision.createdAt.toISOString(),
    prompt,
    skills: skills.map(skill => {
      const text = textById.get(skill.contentId);
      if (text === undefined) throw new Error('KFactory configuration content is unavailable');
      return { name: skill.name, text };
    }),
    workflow: resolveKFactoryWorkflowDefinition(
      revision.workflow === null ? null : kfactoryWorkflowDefinitionSchema.parse(revision.workflow)
    ),
  };
}
