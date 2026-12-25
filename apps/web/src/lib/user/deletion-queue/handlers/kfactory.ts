import 'server-only';

import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import {
  openKFactoryDatabase,
  type KFactoryDatabase,
  type KFactoryTransaction,
} from '@/lib/kfactory/database';
import {
  artifactAcknowledgments,
  artifactAcceptances,
  artifactConsumptions,
  artifactPublications,
  contextLinks,
  handoffRevisionOutputs,
  handoffRevisions,
  handoffs,
} from '@/lib/kfactory/handoff-schema';
import {
  attemptInstructions,
  configurationProfileBindings,
  configurationProfileManagedItems,
  configurationProfilePublications,
  configurationRevisions,
  configurationRevisionSkills,
  configurations,
  contentVersions,
  documentRevisions,
  documents,
  idempotencyRecords,
  instructionVersions,
  kfactoryAccessGrants,
  kfactoryJournal,
  kfactoryMessages,
  taskRevisionMilestones,
  taskRevisionUnitChecklist,
  taskRevisionUnitConditions,
  taskRevisionUnits,
  taskRevisions,
  tasks,
} from '@/lib/kfactory/schema';
import { manualAssertions } from '@/lib/kfactory/transition-schema';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import type {
  DeletionHandlerContext,
  DeletionHandlerOutcome,
} from '@/lib/user/deletion-queue/deletion-types';
import {
  configurationMissing,
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';

type TableDeletionStep = {
  table: PgTable;
  where: SQL;
  orderBy?: SQL;
};

type ProgressResult = {
  outcome?: DeletionHandlerOutcome;
  progress: UserDeletionTaskProgress | undefined;
};

function isMissingBlobError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error && typeof error.name === 'string' ? error.name : '';
  const code =
    'Code' in error && typeof error.Code === 'string'
      ? error.Code
      : 'code' in error && typeof error.code === 'string'
        ? error.code
        : '';
  const status =
    'statusCode' in error && typeof error.statusCode === 'number'
      ? error.statusCode
      : '$metadata' in error &&
          typeof error.$metadata === 'object' &&
          error.$metadata &&
          'httpStatusCode' in error.$metadata &&
          typeof error.$metadata.httpStatusCode === 'number'
        ? error.$metadata.httpStatusCode
        : undefined;
  return (
    name === 'NotFound' ||
    name === 'NoSuchKey' ||
    name === 'BlobNotFound' ||
    code === 'NotFound' ||
    code === 'NoSuchKey' ||
    status === 404
  );
}

async function drainTableStep(
  db: KFactoryDatabase,
  step: TableDeletionStep,
  context: DeletionHandlerContext,
  progress: UserDeletionTaskProgress | undefined
): Promise<ProgressResult> {
  let current = progress;
  while (true) {
    const stop = continueIfLowTime(context, current);
    if (stop) return { outcome: stop, progress: current };

    const orderBy = step.orderBy ?? sql`ctid`;
    const result = await db.execute(sql`
      delete from ${step.table}
      where ctid in (
        select ctid from ${step.table}
        where ${step.where}
        order by ${orderBy}
        limit ${USER_DELETION_RESOURCE_BATCH_SIZE}
      )
    `);
    const deleted = result.rowCount ?? 0;
    if (deleted === 0) return { progress: current };
    current = incrementProcessed(current, deleted);
  }
}

async function drainTransactionalBatch(
  db: KFactoryDatabase,
  context: DeletionHandlerContext,
  progress: UserDeletionTaskProgress | undefined,
  loadBatch: () => Promise<string[]>,
  deleteBatch: (tx: KFactoryTransaction, ids: string[]) => Promise<number>
): Promise<ProgressResult> {
  let current = progress;
  while (true) {
    const stop = continueIfLowTime(context, current);
    if (stop) return { outcome: stop, progress: current };

    const ids = await loadBatch();
    if (ids.length === 0) return { progress: current };

    const deleted = await db.transaction(tx => deleteBatch(tx, ids));
    if (deleted === 0) return { progress: current };
    current = incrementProcessed(current, deleted);
  }
}

async function drainBlobVersions(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  loadBatch: () => Promise<Array<{ id: string; objectKey: string }>>,
  deleteRows: (ids: string[]) => Promise<number>,
  context: DeletionHandlerContext,
  progress: UserDeletionTaskProgress | undefined
): Promise<ProgressResult> {
  let current = progress;
  while (true) {
    const stop = continueIfLowTime(context, current);
    if (stop) return { outcome: stop, progress: current };

    const rows = await loadBatch();
    if (rows.length === 0) return { progress: current };

    for (const row of rows) {
      try {
        await store.delete(row.objectKey);
      } catch (error) {
        if (isMissingBlobError(error)) continue;
        return {
          outcome: {
            kind: 'retry',
            errorCode: 'kfactory_blob_delete_failed',
            httpStatusClass: 'error',
            progress: current,
          },
          progress: current,
        };
      }
    }

    const deleted = await deleteRows(rows.map(row => row.id));
    current = incrementProcessed(current, deleted);
  }
}

export const handleKfactory: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const stop = continueIfLowTime(context, step.progress_json);
  if (stop) return stop;

  let connectionString = '';
  try {
    connectionString = await readServerSecret('FACTORY_DATABASE_URL');
  } catch {
    return configurationMissing();
  }
  if (!connectionString) return configurationMissing();

  let opened: ReturnType<typeof openKFactoryDatabase> | undefined;
  try {
    opened = openKFactoryDatabase(connectionString);
  } catch {
    return configurationMissing();
  }
  if (!opened) return configurationMissing();
  const { db, pool } = opened;

  let progress: UserDeletionTaskProgress | undefined = step.progress_json;
  try {
    let store: KFactoryBlobStore;
    try {
      store = await kfactoryBlobStore();
    } catch {
      return configurationMissing();
    }

    const userTasks = sql`select id from factory.tasks where owner_id = ${userId}`;
    const userTaskRevisions = sql`select id from factory.task_revisions where task_id in (select id from factory.tasks where owner_id = ${userId})`;
    const userConfigurations = sql`select id from factory.configurations where owner_id = ${userId}`;
    const userConfigurationRevisions = sql`select id from factory.configuration_revisions where configuration_id in (select id from factory.configurations where owner_id = ${userId})`;
    const userBindingIds = sql`select configuration_id from factory.configuration_profile_bindings where owner_id = ${userId}`;
    const userContentIds = sql`select id from factory.content_versions where owner_id = ${userId}`;
    const userInstructionIds = sql`select id from factory.instruction_versions where owner_id = ${userId}`;

    const tableSteps: TableDeletionStep[] = [
      {
        table: taskRevisionUnitConditions,
        where: sql`${taskRevisionUnitConditions.revisionId} in (${userTaskRevisions})`,
      },
      {
        table: taskRevisionUnitChecklist,
        where: sql`${taskRevisionUnitChecklist.revisionId} in (${userTaskRevisions})`,
      },
      {
        table: taskRevisionUnits,
        where: sql`${taskRevisionUnits.revisionId} in (${userTaskRevisions})`,
      },
      {
        table: taskRevisionMilestones,
        where: sql`${taskRevisionMilestones.revisionId} in (${userTaskRevisions})`,
      },
      { table: manualAssertions, where: eq(manualAssertions.ownerId, userId) },
      { table: contextLinks, where: eq(contextLinks.ownerId, userId) },
      {
        table: handoffRevisionOutputs,
        where: sql`${handoffRevisionOutputs.taskId} in (${userTasks})`,
      },
      { table: artifactAcknowledgments, where: eq(artifactAcknowledgments.ownerId, userId) },
      { table: artifactConsumptions, where: eq(artifactConsumptions.ownerId, userId) },
      { table: artifactAcceptances, where: eq(artifactAcceptances.ownerId, userId) },
      {
        table: kfactoryMessages,
        where: eq(kfactoryMessages.ownerId, userId),
        orderBy: sql`${kfactoryMessages.sequence} desc`,
      },
      {
        table: artifactPublications,
        where: sql`${artifactPublications.ownerId} = ${userId} or ${artifactPublications.taskId} in (${userTasks})`,
      },
      {
        table: configurationProfileManagedItems,
        where: sql`${configurationProfileManagedItems.configurationId} in (${userBindingIds})`,
      },
      {
        table: configurationProfilePublications,
        where: sql`${configurationProfilePublications.ownerId} = ${userId} or ${configurationProfilePublications.configurationId} in (${userBindingIds})`,
      },
      {
        table: configurationProfileBindings,
        where: sql`${configurationProfileBindings.ownerId} = ${userId} or ${configurationProfileBindings.configurationId} in (${userConfigurations})`,
      },
      {
        table: configurationRevisionSkills,
        where: sql`${configurationRevisionSkills.revisionId} in (${userConfigurationRevisions}) or ${configurationRevisionSkills.contentId} in (${userContentIds})`,
      },
      {
        table: attemptInstructions,
        where: sql`${attemptInstructions.versionId} in (${userInstructionIds})`,
      },
    ];

    await db
      .update(artifactPublications)
      .set({ supersedesPublicationId: null })
      .where(
        sql`${artifactPublications.ownerId} = ${userId} or ${artifactPublications.taskId} in (${userTasks})`
      );

    for (const tableStep of tableSteps) {
      const result = await drainTableStep(db, tableStep, context, progress);
      progress = result.progress;
      if (result.outcome) return result.outcome;
    }

    const handoffResult = await drainTransactionalBatch(
      db,
      context,
      progress,
      async () =>
        (
          await db
            .select({ id: handoffs.id })
            .from(handoffs)
            .where(eq(handoffs.ownerId, userId))
            .limit(USER_DELETION_RESOURCE_BATCH_SIZE)
        ).map(row => row.id),
      async (tx, ids) => {
        const revisions = await tx
          .delete(handoffRevisions)
          .where(inArray(handoffRevisions.handoffId, ids));
        const deletedHandoffs = await tx
          .delete(handoffs)
          .where(and(eq(handoffs.ownerId, userId), inArray(handoffs.id, ids)));
        return (revisions.rowCount ?? 0) + (deletedHandoffs.rowCount ?? 0);
      }
    );
    progress = handoffResult.progress;
    if (handoffResult.outcome) return handoffResult.outcome;

    const taskResult = await drainTransactionalBatch(
      db,
      context,
      progress,
      async () =>
        (
          await db
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.ownerId, userId))
            .limit(USER_DELETION_RESOURCE_BATCH_SIZE)
        ).map(row => row.id),
      async (tx, ids) => {
        const deletedDocumentRevisions = await tx
          .delete(documentRevisions)
          .where(inArray(documentRevisions.taskId, ids));
        const deletedDocuments = await tx.delete(documents).where(inArray(documents.taskId, ids));
        const deletedTaskRevisions = await tx
          .delete(taskRevisions)
          .where(inArray(taskRevisions.taskId, ids));
        const deletedTasks = await tx
          .delete(tasks)
          .where(and(eq(tasks.ownerId, userId), inArray(tasks.id, ids)));
        return (
          (deletedDocumentRevisions.rowCount ?? 0) +
          (deletedDocuments.rowCount ?? 0) +
          (deletedTaskRevisions.rowCount ?? 0) +
          (deletedTasks.rowCount ?? 0)
        );
      }
    );
    progress = taskResult.progress;
    if (taskResult.outcome) return taskResult.outcome;

    const configurationResult = await drainTransactionalBatch(
      db,
      context,
      progress,
      async () =>
        (
          await db
            .select({ id: configurations.id })
            .from(configurations)
            .where(eq(configurations.ownerId, userId))
            .limit(USER_DELETION_RESOURCE_BATCH_SIZE)
        ).map(row => row.id),
      async (tx, ids) => {
        const revisions = await tx
          .delete(configurationRevisions)
          .where(inArray(configurationRevisions.configurationId, ids));
        const deletedConfigurations = await tx
          .delete(configurations)
          .where(and(eq(configurations.ownerId, userId), inArray(configurations.id, ids)));
        return (revisions.rowCount ?? 0) + (deletedConfigurations.rowCount ?? 0);
      }
    );
    progress = configurationResult.progress;
    if (configurationResult.outcome) return configurationResult.outcome;

    const instructionResult = await drainBlobVersions(
      db,
      store,
      () =>
        db
          .select({ id: instructionVersions.id, objectKey: instructionVersions.objectKey })
          .from(instructionVersions)
          .where(eq(instructionVersions.ownerId, userId))
          .limit(USER_DELETION_RESOURCE_BATCH_SIZE),
      async ids => {
        const result = await db
          .delete(instructionVersions)
          .where(
            and(eq(instructionVersions.ownerId, userId), inArray(instructionVersions.id, ids))
          );
        return result.rowCount ?? ids.length;
      },
      context,
      progress
    );
    progress = instructionResult.progress;
    if (instructionResult.outcome) return instructionResult.outcome;

    for (const tableStep of [
      { table: idempotencyRecords, where: eq(idempotencyRecords.ownerId, userId) },
      { table: kfactoryJournal, where: eq(kfactoryJournal.ownerId, userId) },
    ] satisfies TableDeletionStep[]) {
      const result = await drainTableStep(db, tableStep, context, progress);
      progress = result.progress;
      if (result.outcome) return result.outcome;
    }

    const contentResult = await drainBlobVersions(
      db,
      store,
      () =>
        db
          .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
          .from(contentVersions)
          .where(eq(contentVersions.ownerId, userId))
          .limit(USER_DELETION_RESOURCE_BATCH_SIZE),
      async ids => {
        const result = await db
          .delete(contentVersions)
          .where(and(eq(contentVersions.ownerId, userId), inArray(contentVersions.id, ids)));
        return result.rowCount ?? ids.length;
      },
      context,
      progress
    );
    progress = contentResult.progress;
    if (contentResult.outcome) return contentResult.outcome;

    const grantResult = await drainTableStep(
      db,
      { table: kfactoryAccessGrants, where: eq(kfactoryAccessGrants.userId, userId) },
      context,
      progress
    );
    progress = grantResult.progress;
    if (grantResult.outcome) return grantResult.outcome;

    return (progress?.processed_count ?? 0) > 0
      ? { kind: 'succeeded', progress }
      : { kind: 'succeeded' };
  } finally {
    await pool.end().catch(() => undefined);
  }
};
