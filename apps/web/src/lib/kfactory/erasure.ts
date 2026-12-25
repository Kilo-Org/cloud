import { and, eq, inArray, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import {
  artifactAcknowledgments,
  artifactAcceptances,
  artifactConsumptions,
  artifactPublications,
  contextLinks,
  handoffRevisionOutputs,
  handoffRevisions,
  handoffs,
} from './handoff-schema';
import {
  attemptInstructions,
  configurationProfileBindings,
  configurationProfileManagedItems,
  configurationProfilePublications,
  configurationRevisionSkills,
  configurationRevisions,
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
} from './schema';

export type KFactoryErasureResult = {
  deletedRecords: number;
  deletedBlobs: number;
  complete: boolean;
};

export type KFactoryErasureOptions = {
  batchSize?: number;
  shouldContinue?: () => boolean;
};

function isMissingBlobError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name : '';
  const code = typeof record.code === 'string' ? record.code : '';
  const status =
    typeof record.status === 'number'
      ? record.status
      : typeof record.statusCode === 'number'
        ? record.statusCode
        : undefined;
  return (
    status === 404 ||
    name === 'NotFound' ||
    name === 'BlobNotFoundError' ||
    code === 'NotFound' ||
    code === 'NoSuchKey' ||
    code === 'BlobNotFound'
  );
}

async function deleteBlob(store: KFactoryBlobStore, key: string): Promise<void> {
  try {
    await store.delete(key);
  } catch (error) {
    if (!isMissingBlobError(error)) throw error;
  }
}

async function deleteBlobs(store: KFactoryBlobStore, keys: readonly string[]): Promise<void> {
  const results = await Promise.allSettled(keys.map(key => deleteBlob(store, key)));
  const failure = results.find(result => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
}

async function deleteWhere<TTable extends PgTable>(
  tx: KFactoryTransaction,
  table: TTable,
  where: SQL
): Promise<number> {
  const result = await tx.delete(table).where(where);
  return result.rowCount ?? 0;
}

type VersionTable = typeof instructionVersions | typeof contentVersions;

async function deleteVersionBatch(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  table: VersionTable,
  batchSize: number
): Promise<{ selected: number; deletedRecords: number; deletedBlobs: number }> {
  return db.transaction(async tx => {
    const rows = await tx
      .select({ id: table.id, objectKey: table.objectKey })
      .from(table)
      .where(eq(table.ownerId, ownerId))
      .orderBy(table.createdAt, table.id)
      .limit(batchSize)
      .for('update');

    if (rows.length === 0) return { selected: 0, deletedRecords: 0, deletedBlobs: 0 };

    // Delete bodies before version rows so a storage failure rolls the
    // transaction back and the next run retries instead of orphaning objects.
    await deleteBlobs(
      store,
      rows.map(row => row.objectKey)
    );
    const deleted = await tx.delete(table).where(
      and(
        eq(table.ownerId, ownerId),
        inArray(
          table.id,
          rows.map(row => row.id)
        )
      )
    );
    return {
      selected: rows.length,
      deletedRecords: deleted.rowCount ?? rows.length,
      deletedBlobs: rows.length,
    };
  });
}

/**
 * Erases every record owned by `ownerId` in the dedicated Factory database and
 * deletes its private blob objects. Non-version rows are removed in one
 * FK-safe transaction, then instruction/content versions and their blobs are
 * removed in bounded batches so a slow or failed storage call never leaves an
 * unbounded transaction open. Blobs are deleted before their version rows so a
 * storage failure rolls the batch back and a retry cannot orphan objects.
 * Other owners' records and blobs are left untouched.
 */
export async function eraseKFactoryOwnerData(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  options: KFactoryErasureOptions = {}
): Promise<KFactoryErasureResult> {
  const batchSize = Math.max(1, options.batchSize ?? USER_DELETION_RESOURCE_BATCH_SIZE);
  const shouldContinue = options.shouldContinue ?? (() => true);
  let deletedRecords = 0;
  let deletedBlobs = 0;

  if (!shouldContinue()) return { deletedRecords, deletedBlobs, complete: false };

  deletedRecords += await db.transaction(async tx => {
    let count = 0;
    const ownedTaskIds = () =>
      tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.ownerId, ownerId));
    const ownedTaskRevisionIds = () =>
      tx
        .select({ id: taskRevisions.id })
        .from(taskRevisions)
        .where(inArray(taskRevisions.taskId, ownedTaskIds()));
    const ownedConfigurationIds = () =>
      tx
        .select({ id: configurations.id })
        .from(configurations)
        .where(eq(configurations.ownerId, ownerId));
    const ownedConfigurationRevisionIds = () =>
      tx
        .select({ id: configurationRevisions.id })
        .from(configurationRevisions)
        .where(inArray(configurationRevisions.configurationId, ownedConfigurationIds()));

    count += await deleteWhere(
      tx,
      attemptInstructions,
      inArray(
        attemptInstructions.versionId,
        tx
          .select({ id: instructionVersions.id })
          .from(instructionVersions)
          .where(eq(instructionVersions.ownerId, ownerId))
      )
    );

    // Artifact/handoff/context leaves precede their publication, handoff, and task parents.
    count += await deleteWhere(
      tx,
      handoffRevisionOutputs,
      inArray(handoffRevisionOutputs.taskId, ownedTaskIds())
    );
    count += await deleteWhere(tx, contextLinks, eq(contextLinks.ownerId, ownerId));
    count += await deleteWhere(
      tx,
      artifactAcknowledgments,
      eq(artifactAcknowledgments.ownerId, ownerId)
    );
    count += await deleteWhere(tx, artifactConsumptions, eq(artifactConsumptions.ownerId, ownerId));
    count += await deleteWhere(tx, artifactAcceptances, eq(artifactAcceptances.ownerId, ownerId));
    count += await deleteWhere(tx, artifactPublications, eq(artifactPublications.ownerId, ownerId));

    count += await deleteWhere(
      tx,
      handoffRevisions,
      inArray(handoffRevisions.taskId, ownedTaskIds())
    );
    count += await deleteWhere(tx, handoffs, eq(handoffs.ownerId, ownerId));

    // Self-referential publication and message links are removed in one statement per
    // table; PostgreSQL checks the foreign keys after the statement completes.
    count += await deleteWhere(tx, kfactoryMessages, eq(kfactoryMessages.ownerId, ownerId));

    // Task revision children before units, milestones, revisions, documents, and tasks.
    count += await deleteWhere(
      tx,
      taskRevisionUnitConditions,
      inArray(taskRevisionUnitConditions.revisionId, ownedTaskRevisionIds())
    );
    count += await deleteWhere(
      tx,
      taskRevisionUnitChecklist,
      inArray(taskRevisionUnitChecklist.revisionId, ownedTaskRevisionIds())
    );
    count += await deleteWhere(
      tx,
      taskRevisionUnits,
      inArray(taskRevisionUnits.revisionId, ownedTaskRevisionIds())
    );
    count += await deleteWhere(
      tx,
      taskRevisionMilestones,
      inArray(taskRevisionMilestones.revisionId, ownedTaskRevisionIds())
    );
    count += await deleteWhere(
      tx,
      documentRevisions,
      inArray(documentRevisions.taskId, ownedTaskIds())
    );
    count += await deleteWhere(tx, taskRevisions, inArray(taskRevisions.taskId, ownedTaskIds()));
    count += await deleteWhere(tx, documents, eq(documents.ownerId, ownerId));
    count += await deleteWhere(tx, tasks, eq(tasks.ownerId, ownerId));

    // Configuration profile leaves, bindings, revision children, revisions, configs.
    count += await deleteWhere(
      tx,
      configurationProfileManagedItems,
      inArray(
        configurationProfileManagedItems.configurationId,
        tx
          .select({ configurationId: configurationProfileBindings.configurationId })
          .from(configurationProfileBindings)
          .where(eq(configurationProfileBindings.ownerId, ownerId))
      )
    );
    count += await deleteWhere(
      tx,
      configurationProfilePublications,
      eq(configurationProfilePublications.ownerId, ownerId)
    );
    count += await deleteWhere(
      tx,
      configurationProfileBindings,
      eq(configurationProfileBindings.ownerId, ownerId)
    );
    count += await deleteWhere(
      tx,
      configurationRevisionSkills,
      inArray(configurationRevisionSkills.revisionId, ownedConfigurationRevisionIds())
    );
    count += await deleteWhere(
      tx,
      configurationRevisions,
      inArray(configurationRevisions.configurationId, ownedConfigurationIds())
    );
    count += await deleteWhere(tx, configurations, eq(configurations.ownerId, ownerId));

    count += await deleteWhere(tx, idempotencyRecords, eq(idempotencyRecords.ownerId, ownerId));
    count += await deleteWhere(tx, kfactoryJournal, eq(kfactoryJournal.ownerId, ownerId));
    count += await deleteWhere(tx, kfactoryAccessGrants, eq(kfactoryAccessGrants.userId, ownerId));

    return count;
  });

  for (const table of [instructionVersions, contentVersions] as const) {
    for (;;) {
      if (!shouldContinue()) return { deletedRecords, deletedBlobs, complete: false };
      const batch = await deleteVersionBatch(db, store, ownerId, table, batchSize);
      deletedRecords += batch.deletedRecords;
      deletedBlobs += batch.deletedBlobs;
      if (batch.selected < batchSize) break;
    }
  }

  return { deletedRecords, deletedBlobs, complete: true };
}
