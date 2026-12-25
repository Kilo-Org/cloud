import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import { withKFactoryDeletionDatabase } from '@/lib/kfactory/runtime';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import type { KFactoryDatabase, KFactoryTransaction } from '@/lib/kfactory/database';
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
  kfactoryMessages,
  taskRevisionMilestones,
  taskRevisionUnitChecklist,
  taskRevisionUnitConditions,
  taskRevisionUnits,
  taskRevisions,
  tasks,
} from '@/lib/kfactory/schema';
import {
  artifactAcceptances,
  artifactAcknowledgments,
  artifactConsumptions,
  artifactPublications,
  contextLinks,
  handoffRevisionOutputs,
  handoffRevisions,
  handoffs,
} from '@/lib/kfactory/handoff-schema';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  configurationMissing,
  continueIfLowTime,
  incrementProcessed,
  shouldStopStarting,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import type { DeletionHandlerOutcome } from '@/lib/user/deletion-queue/deletion-types';

class DeletionLowTimeSignal extends Error {}

async function hasFactoryRecords(db: KFactoryDatabase, userId: string): Promise<boolean> {
  const result = await db.execute(sql`
    SELECT 1 FROM ${configurations} WHERE ${configurations.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${tasks} WHERE ${tasks.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${documents} WHERE ${documents.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${kfactoryMessages} WHERE ${kfactoryMessages.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${handoffs} WHERE ${handoffs.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${artifactPublications} WHERE ${artifactPublications.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${artifactAcceptances} WHERE ${artifactAcceptances.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${artifactConsumptions} WHERE ${artifactConsumptions.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${artifactAcknowledgments} WHERE ${artifactAcknowledgments.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${contextLinks} WHERE ${contextLinks.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${configurationProfileBindings} WHERE ${configurationProfileBindings.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${configurationProfilePublications} WHERE ${configurationProfilePublications.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${contentVersions} WHERE ${contentVersions.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${instructionVersions} WHERE ${instructionVersions.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${idempotencyRecords} WHERE ${idempotencyRecords.ownerId} = ${userId}
    UNION ALL SELECT 1 FROM ${kfactoryAccessGrants} WHERE ${kfactoryAccessGrants.userId} = ${userId}
    LIMIT 1
  `);
  return result.rows.length > 0;
}

async function deleteRelationalRows(
  tx: KFactoryTransaction,
  userId: string,
  context: Parameters<DeletionHandler>[0]['context']
): Promise<number> {
  const ensureTime = () => {
    if (shouldStopStarting(context)) throw new DeletionLowTimeSignal();
  };

  await tx.execute(sql.raw('SET LOCAL statement_timeout = 5000'));
  await tx.execute(sql.raw('SET LOCAL lock_timeout = 2000'));

  let deleted = 0;
  const remove = async (query: PromiseLike<{ rowCount?: number | null }>) => {
    ensureTime();
    const result = await query;
    deleted += result.rowCount ?? 0;
  };

  const ownedTaskIds = () =>
    tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.ownerId, userId));
  const ownedTaskRevisionIds = () =>
    tx
      .select({ id: taskRevisions.id })
      .from(taskRevisions)
      .where(inArray(taskRevisions.taskId, ownedTaskIds()));
  const ownedConfigurationIds = () =>
    tx
      .select({ id: configurations.id })
      .from(configurations)
      .where(eq(configurations.ownerId, userId));
  const ownedConfigurationRevisionIds = () =>
    tx
      .select({ id: configurationRevisions.id })
      .from(configurationRevisions)
      .where(inArray(configurationRevisions.configurationId, ownedConfigurationIds()));

  await remove(
    tx.delete(handoffRevisionOutputs).where(inArray(handoffRevisionOutputs.taskId, ownedTaskIds()))
  );
  await remove(tx.delete(handoffRevisions).where(inArray(handoffRevisions.taskId, ownedTaskIds())));
  await remove(tx.delete(handoffs).where(eq(handoffs.ownerId, userId)));

  await remove(
    tx.delete(artifactAcknowledgments).where(eq(artifactAcknowledgments.ownerId, userId))
  );
  await remove(tx.delete(artifactConsumptions).where(eq(artifactConsumptions.ownerId, userId)));
  await remove(tx.delete(artifactAcceptances).where(eq(artifactAcceptances.ownerId, userId)));
  await remove(tx.delete(contextLinks).where(eq(contextLinks.ownerId, userId)));
  await remove(tx.delete(artifactPublications).where(eq(artifactPublications.ownerId, userId)));

  await remove(tx.delete(kfactoryMessages).where(eq(kfactoryMessages.ownerId, userId)));
  await remove(
    tx.delete(documentRevisions).where(inArray(documentRevisions.taskId, ownedTaskIds()))
  );
  await remove(tx.delete(documents).where(eq(documents.ownerId, userId)));

  await remove(
    tx
      .delete(taskRevisionUnitConditions)
      .where(inArray(taskRevisionUnitConditions.revisionId, ownedTaskRevisionIds()))
  );
  await remove(
    tx
      .delete(taskRevisionUnitChecklist)
      .where(inArray(taskRevisionUnitChecklist.revisionId, ownedTaskRevisionIds()))
  );
  await remove(
    tx
      .delete(taskRevisionUnits)
      .where(inArray(taskRevisionUnits.revisionId, ownedTaskRevisionIds()))
  );
  await remove(
    tx
      .delete(taskRevisionMilestones)
      .where(inArray(taskRevisionMilestones.revisionId, ownedTaskRevisionIds()))
  );
  await remove(tx.delete(taskRevisions).where(inArray(taskRevisions.taskId, ownedTaskIds())));
  await remove(tx.delete(tasks).where(eq(tasks.ownerId, userId)));

  await remove(
    tx
      .delete(configurationProfileManagedItems)
      .where(inArray(configurationProfileManagedItems.configurationId, ownedConfigurationIds()))
  );
  await remove(
    tx
      .delete(configurationProfilePublications)
      .where(
        or(
          eq(configurationProfilePublications.ownerId, userId),
          inArray(configurationProfilePublications.configurationId, ownedConfigurationIds())
        )
      )
  );
  await remove(
    tx
      .delete(configurationProfileBindings)
      .where(
        or(
          inArray(configurationProfileBindings.configurationId, ownedConfigurationIds()),
          and(
            eq(configurationProfileBindings.ownerId, userId),
            sql`NOT EXISTS (SELECT 1 FROM ${configurationProfileManagedItems} WHERE ${configurationProfileManagedItems.configurationId} = ${configurationProfileBindings.configurationId})`,
            sql`NOT EXISTS (SELECT 1 FROM ${configurationProfilePublications} WHERE ${configurationProfilePublications.configurationId} = ${configurationProfileBindings.configurationId})`
          )
        )
      )
  );
  await remove(
    tx
      .delete(configurationRevisionSkills)
      .where(inArray(configurationRevisionSkills.revisionId, ownedConfigurationRevisionIds()))
  );
  await remove(
    tx
      .delete(configurationRevisions)
      .where(inArray(configurationRevisions.configurationId, ownedConfigurationIds()))
  );
  await remove(tx.delete(configurations).where(eq(configurations.ownerId, userId)));

  await remove(tx.delete(idempotencyRecords).where(eq(idempotencyRecords.ownerId, userId)));
  await remove(tx.delete(kfactoryAccessGrants).where(eq(kfactoryAccessGrants.userId, userId)));

  return deleted;
}

type VersionRow = { id: string; key: string };

type DeleteVersionRowsResult =
  | { outcome: DeletionHandlerOutcome }
  | { outcome: null; progress: UserDeletionTaskProgress };

async function selectUnreferencedVersionRows(params: {
  db: KFactoryDatabase;
  kind: 'content' | 'instruction';
  ownerId: string;
}): Promise<VersionRow[]> {
  const limit = USER_DELETION_RESOURCE_BATCH_SIZE;
  if (params.kind === 'instruction') {
    const result = await params.db.execute<VersionRow>(sql`
      SELECT ${instructionVersions.id} AS id, ${instructionVersions.objectKey} AS key
      FROM ${instructionVersions}
      WHERE ${instructionVersions.ownerId} = ${params.ownerId}
        AND NOT EXISTS (
          SELECT 1 FROM ${attemptInstructions}
          WHERE ${attemptInstructions.versionId} = ${instructionVersions.id}
        )
      ORDER BY ${instructionVersions.createdAt}, ${instructionVersions.id}
      LIMIT ${limit}
    `);
    return result.rows;
  }

  const result = await params.db.execute<VersionRow>(sql`
    SELECT ${contentVersions.id} AS id, ${contentVersions.objectKey} AS key
    FROM ${contentVersions}
    WHERE ${contentVersions.ownerId} = ${params.ownerId}
      AND NOT EXISTS (
        SELECT 1 FROM ${configurationRevisions}
        WHERE ${configurationRevisions.promptContentId} = ${contentVersions.id}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${configurationRevisionSkills}
        WHERE ${configurationRevisionSkills.contentId} = ${contentVersions.id}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${taskRevisions}
        WHERE ${taskRevisions.promptContentId} = ${contentVersions.id}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${taskRevisionMilestones}
        WHERE ${taskRevisionMilestones.planContentId} = ${contentVersions.id}
          OR ${taskRevisionMilestones.exitCriteriaContentId} = ${contentVersions.id}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${taskRevisionUnits}
        WHERE ${taskRevisionUnits.descriptionContentId} = ${contentVersions.id}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${taskRevisionUnitChecklist}
        WHERE ${taskRevisionUnitChecklist.labelContentId} = ${contentVersions.id}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${documentRevisions}
        WHERE ${documentRevisions.contentId} = ${contentVersions.id}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${kfactoryMessages}
        WHERE ${kfactoryMessages.bodyContentId} = ${contentVersions.id}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${handoffRevisions}
        WHERE ${handoffRevisions.summaryContentId} = ${contentVersions.id}
          OR ${handoffRevisions.notesContentId} = ${contentVersions.id}
      )
    ORDER BY ${contentVersions.createdAt}, ${contentVersions.id}
    LIMIT ${limit}
  `);
  return result.rows;
}

async function deleteVersionRowsInBatches(params: {
  db: KFactoryDatabase;
  store: KFactoryBlobStore;
  kind: 'content' | 'instruction';
  ownerId: string;
  context: Parameters<DeletionHandler>[0]['context'];
  progress: UserDeletionTaskProgress;
}): Promise<DeleteVersionRowsResult> {
  let progress = params.progress;
  for (;;) {
    const stop = continueIfLowTime(params.context, progress);
    if (stop) return { outcome: stop };

    let rows: VersionRow[];
    try {
      rows = await selectUnreferencedVersionRows({
        db: params.db,
        kind: params.kind,
        ownerId: params.ownerId,
      });
    } catch {
      return {
        outcome: {
          kind: 'retry',
          errorCode: 'factory_data_query_failed',
          httpStatusClass: 'error',
          progress,
        },
      };
    }

    if (rows.length === 0) return { outcome: null, progress };

    try {
      for (const row of rows) {
        const stopDelete = continueIfLowTime(params.context, progress);
        if (stopDelete) return { outcome: stopDelete };
        await params.store.delete(row.key, { signal: params.context.signal });
      }
    } catch {
      const stopAfterFailure = continueIfLowTime(params.context, progress);
      if (stopAfterFailure) return { outcome: stopAfterFailure };
      return {
        outcome: {
          kind: 'retry',
          errorCode: 'factory_data_blob_delete_failed',
          httpStatusClass: 'error',
          progress,
        },
      };
    }

    try {
      const stopDelete = continueIfLowTime(params.context, progress);
      if (stopDelete) return { outcome: stopDelete };
      const ids = rows.map(row => row.id);
      if (params.kind === 'content') {
        await params.db.execute(sql`
          DELETE FROM ${contentVersions}
          WHERE ${contentVersions.ownerId} = ${params.ownerId}
            AND ${contentVersions.id} IN (${sql.join(
              ids.map(id => sql`${id}::uuid`),
              sql`, `
            )})
        `);
      } else {
        await params.db.execute(sql`
          DELETE FROM ${instructionVersions}
          WHERE ${instructionVersions.ownerId} = ${params.ownerId}
            AND ${instructionVersions.id} IN (${sql.join(
              ids.map(id => sql`${id}::uuid`),
              sql`, `
            )})
        `);
      }
    } catch {
      const stopAfterFailure = continueIfLowTime(params.context, progress);
      if (stopAfterFailure) return { outcome: stopAfterFailure };
      return {
        outcome: {
          kind: 'retry',
          errorCode: 'factory_data_delete_failed',
          httpStatusClass: 'error',
          progress,
        },
      };
    }

    progress = incrementProcessed(progress, rows.length);
  }
}

export const handleFactoryData: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const stop = continueIfLowTime(context, step.progress_json);
  if (stop) return stop;

  let operationStarted = false;
  let latestProgress = step.progress_json;
  try {
    return await withKFactoryDeletionDatabase(async (db): Promise<DeletionHandlerOutcome> => {
      operationStarted = true;

      if (!(await hasFactoryRecords(db, userId))) {
        return (latestProgress.processed_count ?? 0) > 0
          ? { kind: 'succeeded', progress: latestProgress }
          : { kind: 'not_applicable' };
      }

      let store: KFactoryBlobStore;
      try {
        store = await kfactoryBlobStore();
      } catch {
        return configurationMissing();
      }

      let deletedRelational: number;
      try {
        deletedRelational = await db.transaction(tx => deleteRelationalRows(tx, userId, context));
      } catch (error) {
        if (error instanceof DeletionLowTimeSignal) {
          return { kind: 'continue', progress: latestProgress };
        }
        return {
          kind: 'retry',
          errorCode: 'factory_data_delete_failed',
          httpStatusClass: 'error',
          progress: latestProgress,
        };
      }
      if (deletedRelational > 0) {
        latestProgress = incrementProcessed(latestProgress, deletedRelational);
      }

      for (const kind of ['instruction', 'content'] as const) {
        const result = await deleteVersionRowsInBatches({
          db,
          store,
          kind,
          ownerId: userId,
          context,
          progress: latestProgress,
        });
        if (result.outcome) return result.outcome;
        latestProgress = result.progress;
      }

      return (latestProgress.processed_count ?? 0) > 0
        ? { kind: 'succeeded', progress: latestProgress }
        : { kind: 'not_applicable' };
    });
  } catch {
    if (!operationStarted) return configurationMissing();
    return {
      kind: 'retry',
      errorCode: 'factory_data_delete_failed',
      httpStatusClass: 'error',
      progress: latestProgress,
    };
  }
};
