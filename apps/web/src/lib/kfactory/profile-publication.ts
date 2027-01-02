import { and, asc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { MAX_PROFILE_INSTRUCTIONS, MAX_PROFILE_SKILLS } from '@kilocode/cloud-agent-profile';
import { readKFactoryConfigurationRevision } from './configurations';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import { checkKFactoryIdempotentWrite, runKFactoryIdempotentWrite } from './idempotency';
import { resolveKFactoryActorUserId } from './actor';
import { appendKFactoryJournalEntry } from './journal';
import {
  emptyKFactorySkillSyncResult,
  type KFactoryProfileInstructionRecord,
  type KFactoryProfileSkillRecord,
  type KFactoryProfileStore,
  type KFactorySkillSyncResult,
} from './profile-store';
import {
  KFACTORY_PROFILE_INSTRUCTION_NAME,
  projectKFactoryConfigurationRevisionForProfile,
  type KFactoryProfileProjection,
} from './profile-projection';
import {
  configurationProfileBindings,
  configurationProfileManagedItems,
  configurationProfilePublications,
} from './schema';

export const publishKFactoryConfigurationProfileInputSchema = z
  .object({ revisionId: z.uuid() })
  .strict();
export type PublishKFactoryConfigurationProfileInput = z.infer<
  typeof publishKFactoryConfigurationProfileInputSchema
>;

export const kfactoryProfilePublicationConflictReasonSchema = z.enum([
  'existing_unmanaged',
  'missing',
  'modified',
]);
export type KFactoryProfilePublicationConflict = {
  kind: 'instruction' | 'skill';
  name: string;
  reason: z.infer<typeof kfactoryProfilePublicationConflictReasonSchema>;
};

export const kfactoryProfilePublicationIssueReasonSchema = z.enum([
  'profile_unavailable',
  'missing_after_sync',
  'readback_mismatch',
  'not_removed',
  'readback_failed',
]);
export type KFactoryProfilePublicationIssue = {
  kind: 'profile' | 'instruction' | 'skill';
  name: string | null;
  reason: z.infer<typeof kfactoryProfilePublicationIssueReasonSchema>;
};

export const kfactoryProfilePublicationItemSchema = z
  .object({
    kind: z.enum(['instruction', 'skill']),
    name: z.string().min(1).max(100),
    id: z.uuid(),
  })
  .strict();

export const kfactoryProfilePublicationResponseSchema = z
  .object({
    configurationId: z.uuid(),
    revisionId: z.uuid(),
    profileId: z.uuid(),
    status: z.enum(['confirmed', 'partial']),
    items: z.array(kfactoryProfilePublicationItemSchema),
    confirmedRevisionId: z.uuid().nullable(),
    confirmedAt: z.iso.datetime().nullable(),
    issues: z.array(
      z
        .object({
          kind: z.enum(['profile', 'instruction', 'skill']),
          name: z.string().min(1).max(100).nullable(),
          reason: kfactoryProfilePublicationIssueReasonSchema,
        })
        .strict()
    ),
  })
  .strict();
export type KFactoryProfilePublicationResponse = z.infer<
  typeof kfactoryProfilePublicationResponseSchema
>;
export type KFactoryProfilePublicationItem = z.infer<typeof kfactoryProfilePublicationItemSchema>;

export type KFactoryProfilePublicationError =
  | {
      code:
        | 'not_found'
        | 'idempotency_conflict'
        | 'profile_not_bound'
        | 'profile_deleted'
        | 'profile_personal_only';
    }
  | { code: 'reconciliation_required'; revisionId: string }
  | {
      code: 'name_collision' | 'outside_edit';
      conflicts: KFactoryProfilePublicationConflict[];
    }
  | { code: 'profile_limit_reached' };

export type PublishKFactoryConfigurationProfileResult =
  | { status: 'applied' | 'replayed'; response: KFactoryProfilePublicationResponse }
  | { status: 'partial'; response: KFactoryProfilePublicationResponse }
  | { status: 'error'; error: KFactoryProfilePublicationError };

type ManagedIdentityRow = {
  kind: 'instruction' | 'skill';
  name: string;
  cloudId: string;
};

type PlannedInstruction = { type: 'create' } | { type: 'update' | 'noop'; cloudId: string };

type PlannedTargetSkill = {
  name: string;
  rawMarkdown: string;
  action: { type: 'create' } | { type: 'update' | 'noop'; cloudId: string };
};

type PlannedSkillRemoval = {
  name: string;
  cloudId: string;
  action: 'delete' | 'remove_identity';
};

type PublicationPlan = {
  instruction: PlannedInstruction;
  targets: PlannedTargetSkill[];
  removals: PlannedSkillRemoval[];
};

function planProfilePublication(input: {
  target: KFactoryProfileProjection;
  previous: KFactoryProfileProjection | null;
  remoteInstructions: KFactoryProfileInstructionRecord[];
  remoteSkills: KFactoryProfileSkillRecord[];
  managedItems: ManagedIdentityRow[];
  reconcileMode: boolean;
}): { plan: PublicationPlan } | { conflicts: KFactoryProfilePublicationConflict[] } {
  const conflicts: KFactoryProfilePublicationConflict[] = [];
  const managedInstruction =
    input.managedItems.find(
      item => item.kind === 'instruction' && item.name === KFACTORY_PROFILE_INSTRUCTION_NAME
    ) ?? null;
  const remoteInstructionById = new Map(input.remoteInstructions.map(row => [row.id, row]));
  const remoteInstructionByName = new Map(input.remoteInstructions.map(row => [row.name, row]));
  const targetPrompt = input.target.instruction.content;
  const previousPrompt = input.previous?.instruction.content;

  let instruction: PlannedInstruction;
  if (managedInstruction) {
    let remote = remoteInstructionById.get(managedInstruction.cloudId);
    let adopted = false;
    if (!remote) {
      const byName = remoteInstructionByName.get(KFACTORY_PROFILE_INSTRUCTION_NAME);
      if (
        byName &&
        byName.enabled &&
        (byName.content === targetPrompt ||
          (previousPrompt !== undefined && byName.content === previousPrompt))
      ) {
        remote = byName;
        adopted = true;
      }
    }
    if (!remote) {
      conflicts.push({
        kind: 'instruction',
        name: managedInstruction.name,
        reason: 'missing',
      });
      instruction = { type: 'noop', cloudId: managedInstruction.cloudId };
    } else if (remote.name !== KFACTORY_PROFILE_INSTRUCTION_NAME || !remote.enabled) {
      conflicts.push({
        kind: 'instruction',
        name: managedInstruction.name,
        reason: 'modified',
      });
      instruction = { type: 'noop', cloudId: managedInstruction.cloudId };
    } else if (input.reconcileMode && remote.content === targetPrompt) {
      instruction = { type: 'noop', cloudId: remote.id };
    } else if (previousPrompt !== undefined && remote.content === previousPrompt) {
      instruction =
        remote.content === targetPrompt
          ? { type: 'noop', cloudId: remote.id }
          : { type: 'update', cloudId: remote.id };
    } else if (adopted && remote.content === targetPrompt) {
      instruction = { type: 'noop', cloudId: remote.id };
    } else {
      conflicts.push({
        kind: 'instruction',
        name: managedInstruction.name,
        reason: 'modified',
      });
      instruction = { type: 'noop', cloudId: managedInstruction.cloudId };
    }
  } else {
    const remote = remoteInstructionByName.get(KFACTORY_PROFILE_INSTRUCTION_NAME);
    if (remote) {
      if (input.reconcileMode && remote.enabled && remote.content === targetPrompt) {
        instruction = { type: 'noop', cloudId: remote.id };
      } else {
        conflicts.push({
          kind: 'instruction',
          name: KFACTORY_PROFILE_INSTRUCTION_NAME,
          reason: 'existing_unmanaged',
        });
        instruction = { type: 'create' };
      }
    } else {
      instruction = { type: 'create' };
    }
  }

  const managedSkills = input.managedItems.filter(item => item.kind === 'skill');
  const managedSkillByName = new Map(managedSkills.map(item => [item.name, item]));
  const remoteSkillById = new Map(input.remoteSkills.map(row => [row.id, row]));
  const remoteSkillByName = new Map(input.remoteSkills.map(row => [row.name, row]));
  const previousSkills = new Map(
    (input.previous?.skills ?? []).map(skill => [skill.name, skill.rawMarkdown])
  );
  const targetSkillNames = new Set(input.target.skills.map(skill => skill.name));
  const targets: PlannedTargetSkill[] = [];

  for (const targetSkill of input.target.skills) {
    const identity = managedSkillByName.get(targetSkill.name);
    if (identity) {
      const previous = previousSkills.get(targetSkill.name);
      let remote = remoteSkillById.get(identity.cloudId);
      let adopted = false;
      if (!remote) {
        const byName = remoteSkillByName.get(targetSkill.name);
        if (
          byName &&
          byName.name === targetSkill.name &&
          byName.sourceType === 'custom' &&
          byName.enabled &&
          (byName.rawMarkdown === targetSkill.rawMarkdown ||
            (previous !== undefined && byName.rawMarkdown === previous))
        ) {
          remote = byName;
          adopted = true;
        }
      }
      if (!remote) {
        conflicts.push({ kind: 'skill', name: targetSkill.name, reason: 'missing' });
        targets.push({ ...targetSkill, action: { type: 'create' } });
      } else if (
        remote.name !== targetSkill.name ||
        remote.sourceType !== 'custom' ||
        !remote.enabled
      ) {
        conflicts.push({ kind: 'skill', name: targetSkill.name, reason: 'modified' });
        targets.push({
          ...targetSkill,
          action: { type: 'noop', cloudId: identity.cloudId },
        });
      } else if (input.reconcileMode && remote.rawMarkdown === targetSkill.rawMarkdown) {
        targets.push({
          ...targetSkill,
          action: { type: 'noop', cloudId: remote.id },
        });
      } else if (previous !== undefined && remote.rawMarkdown === previous) {
        targets.push({
          ...targetSkill,
          action:
            previous === targetSkill.rawMarkdown
              ? { type: 'noop', cloudId: remote.id }
              : { type: 'update', cloudId: remote.id },
        });
      } else if (adopted && remote.rawMarkdown === targetSkill.rawMarkdown) {
        targets.push({
          ...targetSkill,
          action: { type: 'noop', cloudId: remote.id },
        });
      } else {
        conflicts.push({ kind: 'skill', name: targetSkill.name, reason: 'modified' });
        targets.push({
          ...targetSkill,
          action: { type: 'noop', cloudId: identity.cloudId },
        });
      }
      continue;
    }

    const remote = remoteSkillByName.get(targetSkill.name);
    if (remote) {
      if (
        input.reconcileMode &&
        remote.sourceType === 'custom' &&
        remote.enabled &&
        remote.rawMarkdown === targetSkill.rawMarkdown
      ) {
        targets.push({
          ...targetSkill,
          action: { type: 'noop', cloudId: remote.id },
        });
      } else {
        conflicts.push({
          kind: 'skill',
          name: targetSkill.name,
          reason: 'existing_unmanaged',
        });
        targets.push({ ...targetSkill, action: { type: 'create' } });
      }
    } else {
      targets.push({ ...targetSkill, action: { type: 'create' } });
    }
  }

  const removals: PlannedSkillRemoval[] = [];
  for (const identity of managedSkills) {
    if (targetSkillNames.has(identity.name)) continue;
    const previous = previousSkills.get(identity.name);
    let remote = remoteSkillById.get(identity.cloudId);
    if (!remote) {
      const byName = remoteSkillByName.get(identity.name);
      if (
        byName &&
        byName.name === identity.name &&
        byName.sourceType === 'custom' &&
        byName.enabled &&
        previous !== undefined &&
        byName.rawMarkdown === previous
      ) {
        remote = byName;
      }
    }
    if (!remote) {
      if (input.reconcileMode) {
        removals.push({
          name: identity.name,
          cloudId: identity.cloudId,
          action: 'remove_identity',
        });
      } else {
        conflicts.push({ kind: 'skill', name: identity.name, reason: 'missing' });
      }
      continue;
    }
    if (remote.name !== identity.name || remote.sourceType !== 'custom' || !remote.enabled) {
      conflicts.push({ kind: 'skill', name: identity.name, reason: 'modified' });
      continue;
    }
    if (previous !== undefined && remote.rawMarkdown === previous) {
      removals.push({ name: identity.name, cloudId: remote.id, action: 'delete' });
    } else {
      conflicts.push({ kind: 'skill', name: identity.name, reason: 'modified' });
    }
  }

  if (conflicts.length > 0) return { conflicts };
  return { plan: { instruction, targets, removals } };
}

function planFitsProfileCaps(
  plan: PublicationPlan,
  remoteCounts: {
    instructions: number;
    skills: number;
  }
): boolean {
  if (plan.instruction.type === 'create' && remoteCounts.instructions >= MAX_PROFILE_INSTRUCTIONS) {
    return false;
  }
  const skillCreates = plan.targets.filter(target => target.action.type === 'create').length;
  const skillDeletes = plan.removals.filter(removal => removal.action === 'delete').length;
  return remoteCounts.skills - skillDeletes + skillCreates <= MAX_PROFILE_SKILLS;
}

function toItems(
  instructionId: string | null,
  skills: Map<string, string>
): KFactoryProfilePublicationItem[] {
  const items: KFactoryProfilePublicationItem[] = [];
  if (instructionId) {
    items.push({
      kind: 'instruction',
      name: KFACTORY_PROFILE_INSTRUCTION_NAME,
      id: instructionId,
    });
  }
  for (const [name, id] of [...skills.entries()].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0
  )) {
    items.push({ kind: 'skill', name, id });
  }
  return items;
}

function toResponse(input: {
  configurationId: string;
  revisionId: string;
  profileId: string;
  status: 'confirmed' | 'partial';
  items: KFactoryProfilePublicationItem[];
  confirmedRevisionId: string | null;
  confirmedAt: Date | null;
  issues: KFactoryProfilePublicationIssue[];
}): KFactoryProfilePublicationResponse {
  return {
    configurationId: input.configurationId,
    revisionId: input.revisionId,
    profileId: input.profileId,
    status: input.status,
    items: input.items,
    confirmedRevisionId: input.confirmedRevisionId,
    confirmedAt: input.confirmedAt ? input.confirmedAt.toISOString() : null,
    issues: input.issues,
  };
}

const MAX_PUBLICATION_PLANNING_ATTEMPTS = 3;

type ObservedPublication = typeof configurationProfilePublications.$inferSelect;

function publicationMatchesObserved(observed: ObservedPublication) {
  return and(
    eq(configurationProfilePublications.configurationId, observed.configurationId),
    eq(configurationProfilePublications.ownerId, observed.ownerId),
    eq(configurationProfilePublications.status, observed.status),
    eq(configurationProfilePublications.revisionId, observed.revisionId),
    observed.confirmedRevisionId === null
      ? isNull(configurationProfilePublications.confirmedRevisionId)
      : eq(configurationProfilePublications.confirmedRevisionId, observed.confirmedRevisionId),
    observed.confirmedAt === null
      ? isNull(configurationProfilePublications.confirmedAt)
      : eq(configurationProfilePublications.confirmedAt, observed.confirmedAt),
    eq(configurationProfilePublications.lastAttemptAt, observed.lastAttemptAt),
    eq(configurationProfilePublications.updatedAt, observed.updatedAt)
  );
}

async function claimPublicationAttempt(input: {
  db: KFactoryDatabase;
  ownerId: string;
  configurationId: string;
  revisionId: string;
  observed: ObservedPublication | undefined;
  attemptStartedAt: Date;
}): Promise<boolean> {
  if (!input.observed) {
    const inserted = await input.db
      .insert(configurationProfilePublications)
      .values({
        configurationId: input.configurationId,
        ownerId: input.ownerId,
        revisionId: input.revisionId,
        status: 'pending',
        confirmedRevisionId: null,
        confirmedAt: null,
        lastAttemptAt: input.attemptStartedAt,
        updatedAt: input.attemptStartedAt,
      })
      .onConflictDoNothing({
        target: configurationProfilePublications.configurationId,
      })
      .returning({ configurationId: configurationProfilePublications.configurationId });
    return inserted.length === 1;
  }

  const updated = await input.db
    .update(configurationProfilePublications)
    .set({
      revisionId: input.revisionId,
      status: 'pending',
      lastAttemptAt: input.attemptStartedAt,
      updatedAt: input.attemptStartedAt,
    })
    .where(publicationMatchesObserved(input.observed))
    .returning({ configurationId: configurationProfilePublications.configurationId });
  return updated.length === 1;
}

export async function publishKFactoryConfigurationProfile(input: {
  db: KFactoryDatabase;
  store: KFactoryBlobStore;
  profileStore: KFactoryProfileStore;
  ownerId: string;
  actorUserId?: string;
  configurationId: string;
  idempotencyKey: string;
  revisionId: string;
}): Promise<PublishKFactoryConfigurationProfileResult> {
  if (input.ownerId.startsWith('org:')) {
    return { status: 'error', error: { code: 'profile_personal_only' } };
  }
  const actorUserId = resolveKFactoryActorUserId(input);
  const request = {
    configurationId: input.configurationId,
    revisionId: input.revisionId,
  };
  const idempotency = {
    db: input.db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope: 'configurations.publish_profile',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryProfilePublicationResponseSchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') {
    return { status: 'error', error: { code: 'idempotency_conflict' } };
  }

  const targetRevision = await readKFactoryConfigurationRevision(
    input.db,
    input.store,
    input.ownerId,
    input.configurationId,
    input.revisionId
  );
  if (!targetRevision) return { status: 'error', error: { code: 'not_found' } };
  const targetProjection = projectKFactoryConfigurationRevisionForProfile(targetRevision);

  let prepared: {
    binding: typeof configurationProfileBindings.$inferSelect;
    plan: PublicationPlan;
    managedItems: ManagedIdentityRow[];
  } | null = null;

  for (
    let planningAttempt = 0;
    planningAttempt < MAX_PUBLICATION_PLANNING_ATTEMPTS;
    planningAttempt += 1
  ) {
    const [binding] = await input.db
      .select()
      .from(configurationProfileBindings)
      .where(
        and(
          eq(configurationProfileBindings.configurationId, input.configurationId),
          eq(configurationProfileBindings.ownerId, input.ownerId)
        )
      )
      .limit(1);
    if (!binding || binding.status !== 'connected') {
      return { status: 'error', error: { code: 'profile_not_bound' } };
    }

    const [publication] = await input.db
      .select()
      .from(configurationProfilePublications)
      .where(
        and(
          eq(configurationProfilePublications.configurationId, input.configurationId),
          eq(configurationProfilePublications.ownerId, input.ownerId)
        )
      )
      .limit(1);
    const incompleteAttempt =
      publication !== undefined &&
      (publication.status === 'pending' || publication.status === 'partial');
    if (incompleteAttempt && publication.revisionId !== input.revisionId) {
      return {
        status: 'error',
        error: { code: 'reconciliation_required', revisionId: publication.revisionId },
      };
    }
    const reconcileMode = incompleteAttempt;

    const previousConfirmedRevisionId = publication?.confirmedRevisionId ?? null;
    const previousProjection = previousConfirmedRevisionId
      ? await (async () => {
          const previousRevision = await readKFactoryConfigurationRevision(
            input.db,
            input.store,
            input.ownerId,
            input.configurationId,
            previousConfirmedRevisionId
          );
          if (!previousRevision) throw new Error('KFactory configuration revision is unavailable');
          return projectKFactoryConfigurationRevisionForProfile(previousRevision);
        })()
      : null;

    const profileLookup = await input.profileStore.lookupPersonalProfile(binding.profileId);
    if (profileLookup.status !== 'found') {
      return { status: 'error', error: { code: 'profile_deleted' } };
    }

    const [remoteInstructions, remoteSkills, managedRows] = await Promise.all([
      input.profileStore.listInstructions(binding.profileId),
      input.profileStore.listSkills(binding.profileId),
      input.db
        .select({
          kind: configurationProfileManagedItems.kind,
          name: configurationProfileManagedItems.name,
          cloudId: configurationProfileManagedItems.cloudId,
        })
        .from(configurationProfileManagedItems)
        .where(eq(configurationProfileManagedItems.configurationId, input.configurationId))
        .orderBy(
          asc(configurationProfileManagedItems.kind),
          asc(configurationProfileManagedItems.name)
        ),
    ]);
    const managedItems: ManagedIdentityRow[] = managedRows;

    const planned = planProfilePublication({
      target: targetProjection,
      previous: previousProjection,
      remoteInstructions,
      remoteSkills,
      managedItems,
      reconcileMode,
    });
    if ('conflicts' in planned) {
      const errorCode = planned.conflicts.some(conflict => conflict.reason === 'existing_unmanaged')
        ? 'name_collision'
        : 'outside_edit';
      return {
        status: 'error',
        error: { code: errorCode, conflicts: planned.conflicts },
      };
    }
    if (
      !planFitsProfileCaps(planned.plan, {
        instructions: remoteInstructions.length,
        skills: remoteSkills.length,
      })
    ) {
      return { status: 'error', error: { code: 'profile_limit_reached' } };
    }

    const claimed = await claimPublicationAttempt({
      db: input.db,
      ownerId: input.ownerId,
      configurationId: input.configurationId,
      revisionId: input.revisionId,
      observed: publication,
      attemptStartedAt: new Date(),
    });
    if (!claimed) {
      const replay = await checkKFactoryIdempotentWrite(idempotency);
      if (replay.status === 'replayed') return replay;
      if (replay.status === 'conflict') {
        return { status: 'error', error: { code: 'idempotency_conflict' } };
      }
      continue;
    }
    prepared = { binding, plan: planned.plan, managedItems };
    break;
  }

  if (!prepared) {
    const [current] = await input.db
      .select({ revisionId: configurationProfilePublications.revisionId })
      .from(configurationProfilePublications)
      .where(eq(configurationProfilePublications.configurationId, input.configurationId))
      .limit(1);
    return {
      status: 'error',
      error: {
        code: 'reconciliation_required',
        revisionId: current?.revisionId ?? input.revisionId,
      },
    };
  }
  const { binding, plan, managedItems } = prepared;

  const managedInstruction =
    managedItems.find(
      item => item.kind === 'instruction' && item.name === KFACTORY_PROFILE_INSTRUCTION_NAME
    ) ?? null;
  let finalInstructionId: string | null = managedInstruction?.cloudId ?? null;
  const finalManagedSkills = new Map(
    managedItems.filter(item => item.kind === 'skill').map(item => [item.name, item.cloudId])
  );

  if (plan.instruction.type === 'create') {
    try {
      const created = await input.profileStore.createInstruction(binding.profileId, {
        name: KFACTORY_PROFILE_INSTRUCTION_NAME,
        content: targetProjection.instruction.content,
      });
      finalInstructionId = created.id;
    } catch {
      finalInstructionId = null;
    }
  } else if (plan.instruction.type === 'update') {
    try {
      await input.profileStore.updateInstruction(binding.profileId, plan.instruction.cloudId, {
        content: targetProjection.instruction.content,
      });
    } catch {
      // Read-back verifies the write and reports a partial result.
    }
    finalInstructionId = plan.instruction.cloudId;
  } else {
    finalInstructionId = plan.instruction.cloudId;
  }

  const skillSyncPlan = {
    deletes: plan.removals.flatMap(removal =>
      removal.action === 'delete' ? [{ name: removal.name, skillId: removal.cloudId }] : []
    ),
    updates: plan.targets.flatMap(target =>
      target.action.type === 'update'
        ? [
            {
              name: target.name,
              skillId: target.action.cloudId,
              rawMarkdown: target.rawMarkdown,
            },
          ]
        : []
    ),
    creates: plan.targets.flatMap(target =>
      target.action.type === 'create'
        ? [{ name: target.name, rawMarkdown: target.rawMarkdown }]
        : []
    ),
  };
  let skillSync: KFactorySkillSyncResult;
  try {
    skillSync = await input.profileStore.syncSkills(binding.profileId, skillSyncPlan);
  } catch {
    // A failed write is verified by read-back before any outcome is reported.
    skillSync = emptyKFactorySkillSyncResult();
  }

  const deletedSkillNames = new Set(
    skillSync.deletes.filter(result => result.status === 'deleted').map(result => result.name)
  );
  for (const removal of plan.removals) {
    if (removal.action === 'remove_identity' || deletedSkillNames.has(removal.name)) {
      finalManagedSkills.delete(removal.name);
    }
    // Read-back keeps a failed removal's identity and reports it as not removed.
  }

  const createdSkillIds = new Map<string, string>();
  for (const result of skillSync.creates) {
    if (result.status === 'created') createdSkillIds.set(result.name, result.id);
  }
  for (const targetSkill of plan.targets) {
    if (targetSkill.action.type === 'create') {
      const createdId = createdSkillIds.get(targetSkill.name);
      if (createdId !== undefined) finalManagedSkills.set(targetSkill.name, createdId);
      // Read-back may adopt an ambiguous create or report it as missing.
    } else {
      finalManagedSkills.set(targetSkill.name, targetSkill.action.cloudId);
    }
  }

  const issues: KFactoryProfilePublicationIssue[] = [];
  let remoteAfter: {
    instructions: KFactoryProfileInstructionRecord[];
    skills: KFactoryProfileSkillRecord[];
  } | null = null;
  try {
    const lookupAfter = await input.profileStore.lookupPersonalProfile(binding.profileId);
    if (lookupAfter.status !== 'found') {
      issues.push({ kind: 'profile', name: null, reason: 'profile_unavailable' });
    } else {
      const [instructions, skills] = await Promise.all([
        input.profileStore.listInstructions(binding.profileId),
        input.profileStore.listSkills(binding.profileId),
      ]);
      remoteAfter = { instructions, skills };
    }
  } catch {
    issues.push({ kind: 'profile', name: null, reason: 'readback_failed' });
  }

  if (remoteAfter) {
    const instructionsById = new Map(remoteAfter.instructions.map(row => [row.id, row]));
    const instructionsByName = new Map(remoteAfter.instructions.map(row => [row.name, row]));
    const skillsById = new Map(remoteAfter.skills.map(row => [row.id, row]));
    const skillsByName = new Map(remoteAfter.skills.map(row => [row.name, row]));

    if (finalInstructionId) {
      const remote = instructionsById.get(finalInstructionId);
      if (!remote) {
        if (plan.instruction.type === 'create') {
          const byName = instructionsByName.get(KFACTORY_PROFILE_INSTRUCTION_NAME);
          if (byName && byName.enabled && byName.content === targetProjection.instruction.content) {
            finalInstructionId = byName.id;
          } else {
            finalInstructionId = null;
            issues.push({
              kind: 'instruction',
              name: KFACTORY_PROFILE_INSTRUCTION_NAME,
              reason: byName ? 'readback_mismatch' : 'missing_after_sync',
            });
          }
        } else {
          issues.push({
            kind: 'instruction',
            name: KFACTORY_PROFILE_INSTRUCTION_NAME,
            reason: 'missing_after_sync',
          });
        }
      } else if (
        remote.name !== KFACTORY_PROFILE_INSTRUCTION_NAME ||
        !remote.enabled ||
        remote.content !== targetProjection.instruction.content
      ) {
        issues.push({
          kind: 'instruction',
          name: KFACTORY_PROFILE_INSTRUCTION_NAME,
          reason: 'readback_mismatch',
        });
      }
    } else {
      const remote = instructionsByName.get(KFACTORY_PROFILE_INSTRUCTION_NAME);
      if (remote && remote.enabled && remote.content === targetProjection.instruction.content) {
        finalInstructionId = remote.id;
      } else if (remote) {
        issues.push({
          kind: 'instruction',
          name: KFACTORY_PROFILE_INSTRUCTION_NAME,
          reason: 'readback_mismatch',
        });
      } else {
        issues.push({
          kind: 'instruction',
          name: KFACTORY_PROFILE_INSTRUCTION_NAME,
          reason: 'missing_after_sync',
        });
      }
    }

    for (const targetSkill of targetProjection.skills) {
      const skillId = finalManagedSkills.get(targetSkill.name);
      if (skillId) {
        const remote = skillsById.get(skillId);
        if (!remote) {
          issues.push({ kind: 'skill', name: targetSkill.name, reason: 'missing_after_sync' });
        } else if (
          remote.name !== targetSkill.name ||
          remote.sourceType !== 'custom' ||
          !remote.enabled ||
          remote.rawMarkdown !== targetSkill.rawMarkdown
        ) {
          issues.push({ kind: 'skill', name: targetSkill.name, reason: 'readback_mismatch' });
        }
      } else {
        const remote = skillsByName.get(targetSkill.name);
        if (
          remote &&
          remote.sourceType === 'custom' &&
          remote.enabled &&
          remote.rawMarkdown === targetSkill.rawMarkdown
        ) {
          finalManagedSkills.set(targetSkill.name, remote.id);
        } else if (remote) {
          issues.push({ kind: 'skill', name: targetSkill.name, reason: 'readback_mismatch' });
        } else {
          issues.push({ kind: 'skill', name: targetSkill.name, reason: 'missing_after_sync' });
        }
      }
    }

    for (const removal of plan.removals) {
      const remote = skillsById.get(removal.cloudId);
      if (remote) {
        issues.push({ kind: 'skill', name: removal.name, reason: 'not_removed' });
      } else {
        finalManagedSkills.delete(removal.name);
      }
    }

    for (const [name, id] of finalManagedSkills.entries()) {
      if (!skillsById.has(id)) {
        const remote = skillsByName.get(name);
        if (!remote) {
          finalManagedSkills.delete(name);
        }
      }
    }
  }

  const items = toItems(finalInstructionId, finalManagedSkills);
  const persistOutcome = async (
    tx: KFactoryTransaction,
    status: 'confirmed' | 'partial'
  ): Promise<KFactoryProfilePublicationResponse> => {
    const now = new Date();
    await tx
      .delete(configurationProfileManagedItems)
      .where(eq(configurationProfileManagedItems.configurationId, input.configurationId));
    if (items.length > 0) {
      await tx.insert(configurationProfileManagedItems).values(
        items.map(item => ({
          configurationId: input.configurationId,
          kind: item.kind,
          name: item.name,
          cloudId: item.id,
          createdAt: now,
          updatedAt: now,
        }))
      );
    }
    const [updated] = await tx
      .update(configurationProfilePublications)
      .set(
        status === 'confirmed'
          ? {
              revisionId: input.revisionId,
              status: 'confirmed',
              confirmedRevisionId: input.revisionId,
              confirmedAt: now,
              lastAttemptAt: now,
              updatedAt: now,
            }
          : {
              revisionId: input.revisionId,
              status: 'partial',
              lastAttemptAt: now,
              updatedAt: now,
            }
      )
      .where(
        and(
          eq(configurationProfilePublications.configurationId, input.configurationId),
          eq(configurationProfilePublications.ownerId, input.ownerId)
        )
      )
      .returning({
        confirmedRevisionId: configurationProfilePublications.confirmedRevisionId,
        confirmedAt: configurationProfilePublications.confirmedAt,
      });
    if (!updated) throw new Error('KFactory profile publication is unavailable');

    await appendKFactoryJournalEntry(tx, {
      ownerId: input.ownerId,
      actor: { kind: 'user', userId: actorUserId },
      action: 'publish_configuration_profile',
      target: `configuration:${input.configurationId}`,
      outcome: status,
      configurationId: input.configurationId,
      revisionId: input.revisionId,
      version: targetRevision.version,
    });

    return toResponse({
      configurationId: input.configurationId,
      revisionId: input.revisionId,
      profileId: binding.profileId,
      status,
      items,
      confirmedRevisionId: updated.confirmedRevisionId,
      confirmedAt: updated.confirmedAt,
      issues: status === 'confirmed' ? [] : issues,
    });
  };

  if (issues.length === 0) {
    const result = await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryProfilePublicationResponseSchema,
      write: async tx => persistOutcome(tx, 'confirmed'),
    });
    if (result.status === 'conflict') {
      return { status: 'error', error: { code: 'idempotency_conflict' } };
    }
    return result;
  }

  const response = await input.db.transaction(async tx => persistOutcome(tx, 'partial'));
  return { status: 'partial', response };
}
