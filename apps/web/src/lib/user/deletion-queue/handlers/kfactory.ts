import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { KFactoryDatabase, KFactoryTransaction } from '@/lib/kfactory/database';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';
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
import { manualAssertions } from '@/lib/kfactory/transition-schema';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';

const KFACTORY_BLOB_DELETE_BATCH_SIZE = 50;

type KFactoryBlobRow = {
  kind: 'content' | 'instruction';
  id: string;
  objectKey: string;
};

async function loadKFactoryBlobCandidates(
  db: KFactoryDatabase,
  userId: string,
  limit: number
): Promise<KFactoryBlobRow[]> {
  const contentRows = await db
    .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
    .from(contentVersions)
    .where(eq(contentVersions.ownerId, userId))
    .orderBy(asc(contentVersions.createdAt), asc(contentVersions.id))
    .limit(limit);
  const rows: KFactoryBlobRow[] = contentRows.map(row => ({ kind: 'content', ...row }));
  if (rows.length >= limit) return rows;

  const instructionRows = await db
    .select({ id: instructionVersions.id, objectKey: instructionVersions.objectKey })
    .from(instructionVersions)
    .where(eq(instructionVersions.ownerId, userId))
    .orderBy(asc(instructionVersions.createdAt), asc(instructionVersions.id))
    .limit(limit - rows.length);
  for (const row of instructionRows) {
    rows.push({ kind: 'instruction', ...row });
  }
  return rows;
}

async function lockKFactoryBlobRows(
  tx: KFactoryTransaction,
  userId: string,
  candidates: readonly KFactoryBlobRow[]
): Promise<KFactoryBlobRow[]> {
  if (candidates.length === 0) return [];
  const expectedKeys = new Map(candidates.map(row => [`${row.kind}:${row.id}`, row.objectKey]));
  const locked = new Set<string>();

  const contentIds = candidates.filter(row => row.kind === 'content').map(row => row.id);
  if (contentIds.length > 0) {
    const contentRows = await tx
      .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
      .from(contentVersions)
      .where(and(eq(contentVersions.ownerId, userId), inArray(contentVersions.id, contentIds)))
      .for('update');
    for (const row of contentRows) {
      const key = `content:${row.id}`;
      if (expectedKeys.get(key) === row.objectKey) locked.add(key);
    }
  }

  const instructionIds = candidates.filter(row => row.kind === 'instruction').map(row => row.id);
  if (instructionIds.length > 0) {
    const instructionRows = await tx
      .select({ id: instructionVersions.id, objectKey: instructionVersions.objectKey })
      .from(instructionVersions)
      .where(
        and(
          eq(instructionVersions.ownerId, userId),
          inArray(instructionVersions.id, instructionIds)
        )
      )
      .for('update');
    for (const row of instructionRows) {
      const key = `instruction:${row.id}`;
      if (expectedKeys.get(key) === row.objectKey) locked.add(key);
    }
  }

  return candidates.filter(row => locked.has(`${row.kind}:${row.id}`));
}

async function loadKFactoryBlobBatch(
  tx: KFactoryTransaction,
  userId: string,
  limit: number
): Promise<KFactoryBlobRow[]> {
  const contentRows = await tx
    .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
    .from(contentVersions)
    .where(eq(contentVersions.ownerId, userId))
    .orderBy(asc(contentVersions.createdAt), asc(contentVersions.id))
    .limit(limit)
    .for('update');
  const rows: KFactoryBlobRow[] = contentRows.map(row => ({ kind: 'content', ...row }));
  if (rows.length >= limit) return rows;

  const instructionRows = await tx
    .select({ id: instructionVersions.id, objectKey: instructionVersions.objectKey })
    .from(instructionVersions)
    .where(eq(instructionVersions.ownerId, userId))
    .orderBy(asc(instructionVersions.createdAt), asc(instructionVersions.id))
    .limit(limit - rows.length)
    .for('update');
  for (const row of instructionRows) {
    rows.push({ kind: 'instruction', ...row });
  }
  return rows;
}

async function deleteOwnedKFactoryRows(
  tx: KFactoryTransaction,
  userId: string,
  blobRows: readonly KFactoryBlobRow[]
): Promise<number> {
  let deleted = 0;
  const remove = async (query: PromiseLike<{ rowCount: number | null }>) => {
    const result = await query;
    deleted += result.rowCount ?? 0;
  };

  const ownedConfigurationIds = tx
    .select({ id: configurations.id })
    .from(configurations)
    .where(eq(configurations.ownerId, userId));
  const ownedTaskIds = tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.ownerId, userId));
  const ownedTaskRevisionIds = tx
    .select({ id: taskRevisions.id })
    .from(taskRevisions)
    .innerJoin(tasks, eq(taskRevisions.taskId, tasks.id))
    .where(eq(tasks.ownerId, userId));
  const ownedConfigurationRevisionIds = tx
    .select({ id: configurationRevisions.id })
    .from(configurationRevisions)
    .where(inArray(configurationRevisions.configurationId, ownedConfigurationIds));

  await remove(
    tx
      .delete(attemptInstructions)
      .where(
        inArray(
          attemptInstructions.versionId,
          tx
            .select({ id: instructionVersions.id })
            .from(instructionVersions)
            .where(eq(instructionVersions.ownerId, userId))
        )
      )
  );

  for (;;) {
    const result = await tx.execute(sql`
        DELETE FROM factory.messages m
        WHERE m.owner_id = ${userId}
          AND NOT EXISTS (
            SELECT 1 FROM factory.messages child
            WHERE child.task_id = m.task_id
              AND child.id <> m.id
              AND (child.reply_to_message_id = m.id OR child.thread_id = m.id)
          )
      `);
    const count = result.rowCount ?? 0;
    deleted += count;
    if (count === 0) break;
  }
  const [remainingMessage] = await tx
    .select({ id: kfactoryMessages.id })
    .from(kfactoryMessages)
    .where(eq(kfactoryMessages.ownerId, userId))
    .limit(1);
  if (remainingMessage) {
    throw new Error('KFactory messages could not be deleted');
  }

  await remove(
    tx.delete(handoffRevisionOutputs).where(inArray(handoffRevisionOutputs.taskId, ownedTaskIds))
  );
  await remove(tx.delete(handoffRevisions).where(inArray(handoffRevisions.taskId, ownedTaskIds)));
  await remove(tx.delete(handoffs).where(eq(handoffs.ownerId, userId)));

  await remove(
    tx.delete(artifactAcknowledgments).where(eq(artifactAcknowledgments.ownerId, userId))
  );
  await remove(tx.delete(artifactConsumptions).where(eq(artifactConsumptions.ownerId, userId)));
  await remove(tx.delete(artifactAcceptances).where(eq(artifactAcceptances.ownerId, userId)));
  await remove(tx.delete(contextLinks).where(eq(contextLinks.ownerId, userId)));
  await remove(tx.delete(manualAssertions).where(eq(manualAssertions.ownerId, userId)));

  await tx
    .update(artifactPublications)
    .set({ supersedesPublicationId: null })
    .where(eq(artifactPublications.ownerId, userId));
  await remove(tx.delete(artifactPublications).where(eq(artifactPublications.ownerId, userId)));

  await remove(tx.delete(documentRevisions).where(inArray(documentRevisions.taskId, ownedTaskIds)));
  await remove(tx.delete(documents).where(eq(documents.ownerId, userId)));

  await remove(
    tx
      .delete(taskRevisionUnitConditions)
      .where(inArray(taskRevisionUnitConditions.revisionId, ownedTaskRevisionIds))
  );
  await remove(
    tx
      .delete(taskRevisionUnitChecklist)
      .where(inArray(taskRevisionUnitChecklist.revisionId, ownedTaskRevisionIds))
  );
  await remove(
    tx.delete(taskRevisionUnits).where(inArray(taskRevisionUnits.revisionId, ownedTaskRevisionIds))
  );
  await remove(
    tx
      .delete(taskRevisionMilestones)
      .where(inArray(taskRevisionMilestones.revisionId, ownedTaskRevisionIds))
  );
  await remove(tx.delete(taskRevisions).where(inArray(taskRevisions.taskId, ownedTaskIds)));
  await remove(tx.delete(tasks).where(eq(tasks.ownerId, userId)));

  await remove(
    tx
      .delete(configurationProfilePublications)
      .where(eq(configurationProfilePublications.ownerId, userId))
  );
  await remove(
    tx
      .delete(configurationProfileManagedItems)
      .where(inArray(configurationProfileManagedItems.configurationId, ownedConfigurationIds))
  );
  await remove(
    tx.delete(configurationProfileBindings).where(eq(configurationProfileBindings.ownerId, userId))
  );
  await remove(
    tx
      .delete(configurationRevisionSkills)
      .where(inArray(configurationRevisionSkills.revisionId, ownedConfigurationRevisionIds))
  );
  await remove(
    tx
      .delete(configurationRevisions)
      .where(inArray(configurationRevisions.configurationId, ownedConfigurationIds))
  );
  await remove(tx.delete(configurations).where(eq(configurations.ownerId, userId)));

  await remove(tx.delete(idempotencyRecords).where(eq(idempotencyRecords.ownerId, userId)));
  await remove(tx.delete(kfactoryJournal).where(eq(kfactoryJournal.ownerId, userId)));
  await remove(tx.delete(kfactoryAccessGrants).where(eq(kfactoryAccessGrants.userId, userId)));

  const contentRows = blobRows.filter(row => row.kind === 'content');
  if (contentRows.length > 0) {
    await remove(
      tx.delete(contentVersions).where(
        and(
          eq(contentVersions.ownerId, userId),
          inArray(
            contentVersions.id,
            contentRows.map(row => row.id)
          ),
          inArray(
            contentVersions.objectKey,
            contentRows.map(row => row.objectKey)
          )
        )
      )
    );
  }
  const instructionRows = blobRows.filter(row => row.kind === 'instruction');
  if (instructionRows.length > 0) {
    await remove(
      tx.delete(instructionVersions).where(
        and(
          eq(instructionVersions.ownerId, userId),
          inArray(
            instructionVersions.id,
            instructionRows.map(row => row.id)
          ),
          inArray(
            instructionVersions.objectKey,
            instructionRows.map(row => row.objectKey)
          )
        )
      )
    );
  }

  return deleted;
}

export const handleKfactory: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const priorProgress = step.progress_json;
  const hasPriorProgress =
    (priorProgress.processed_count ?? 0) > 0 || (priorProgress.scanned_count ?? 0) > 0;

  if (!kfactoryEnabled()) {
    return hasPriorProgress
      ? { kind: 'needs_attention', errorCode: 'kfactory_unavailable', progress: priorProgress }
      : { kind: 'not_applicable' };
  }

  const initialStop = continueIfLowTime(context, priorProgress);
  if (initialStop) return initialStop;

  let progress = priorProgress;
  let didWork = false;
  let store: KFactoryBlobStore | undefined;
  const stage: { current: 'blob' | 'database' } = { current: 'database' };

  type BatchOutcome =
    | { kind: 'empty'; deleted: number; hasRemaining: boolean }
    | {
        kind: 'processed';
        deleted: number;
        processedRows: number;
        stopForLowTime: boolean;
      };

  try {
    return await withKFactoryDatabase(async db => {
      for (;;) {
        const stop = continueIfLowTime(context, progress);
        if (stop) return stop;

        let batch: BatchOutcome;
        try {
          stage.current = 'database';
          const candidates = await loadKFactoryBlobCandidates(
            db,
            userId,
            KFACTORY_BLOB_DELETE_BATCH_SIZE
          );
          if (candidates.length === 0) {
            batch = await db.transaction(async tx => {
              const deleted = await deleteOwnedKFactoryRows(tx, userId, []);
              const remaining = await loadKFactoryBlobBatch(tx, userId, 1);
              return { kind: 'empty' as const, deleted, hasRemaining: remaining.length > 0 };
            });
          } else {
            // Delete the first pass of blobs before taking row locks so slow
            // storage cannot hold a transaction open. The transaction below
            // locks the selected rows, deletes their rows, then re-deletes
            // those same keys before committing.
            stage.current = 'blob';
            store ??= await kfactoryBlobStore();
            const activeStore = store;

            const deletedRows: KFactoryBlobRow[] = [];
            let stopForLowTime = false;
            for (const row of candidates) {
              const rowStop = continueIfLowTime(context, progress);
              if (rowStop) {
                stopForLowTime = true;
                break;
              }

              await activeStore.delete(row.objectKey);
              deletedRows.push(row);
            }

            if (deletedRows.length === 0) {
              return { kind: 'continue', progress };
            }

            stage.current = 'database';
            batch = await db.transaction(async tx => {
              const lockedRows = await lockKFactoryBlobRows(tx, userId, deletedRows);
              const deleted = await deleteOwnedKFactoryRows(tx, userId, lockedRows);

              // Rows remain locked until this transaction commits. Delete the
              // blobs again after removing the rows so an in-flight upload
              // that wrote its object after the first delete cannot orphan a
              // blob. Only this pass, bounded to one batch of object keys,
              // runs while row locks are held.
              stage.current = 'blob';
              for (const row of lockedRows) {
                await activeStore.delete(row.objectKey);
              }
              stage.current = 'database';

              return {
                kind: 'processed' as const,
                deleted,
                processedRows: lockedRows.length,
                stopForLowTime,
              };
            });
          }
        } catch {
          return {
            kind: 'retry',
            errorCode:
              stage.current === 'blob' ? 'kfactory_blob_delete_failed' : 'kfactory_delete_failed',
            httpStatusClass: 'error',
            progress,
          };
        }

        if (batch.deleted > 0) {
          progress = incrementProcessed(progress, batch.deleted);
          didWork = true;
        }
        if (batch.kind === 'processed') {
          if (batch.processedRows > 0) didWork = true;
          if (batch.stopForLowTime) {
            return { kind: 'continue', progress };
          }
          continue;
        }
        if (batch.hasRemaining) continue;
        break;
      }

      return didWork || hasPriorProgress
        ? { kind: 'succeeded', progress }
        : { kind: 'not_applicable' };
    });
  } catch {
    return {
      kind: 'retry',
      errorCode:
        stage.current === 'blob' ? 'kfactory_blob_delete_failed' : 'kfactory_delete_failed',
      httpStatusClass: 'error',
      progress,
    };
  }
};
