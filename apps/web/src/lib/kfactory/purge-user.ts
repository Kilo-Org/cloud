import { and, asc, eq, inArray, notExists, or, sql } from 'drizzle-orm';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase } from './database';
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
  instructionVersions,
  kfactoryAccessGrants,
  kfactoryMessages,
  taskRevisionMilestones,
  taskRevisionUnitChecklist,
  taskRevisionUnitConditions,
  taskRevisionUnits,
  taskRevisions,
  tasks,
} from './schema';

export class KFactoryBlobPurgeError extends Error {
  readonly blobsDeleted: number;
  readonly recordsDeleted: number;

  constructor(details: { blobsDeleted?: number; recordsDeleted?: number } = {}) {
    super('KFactory user blob purge failed');
    this.name = 'KFactoryBlobPurgeError';
    this.blobsDeleted = details.blobsDeleted ?? 0;
    this.recordsDeleted = details.recordsDeleted ?? 0;
  }
}

export type KFactoryUserPurgeResult = {
  blobsDeleted: number;
  recordsDeleted: number;
  hasMore: boolean;
};

export type KFactoryUserPurgeOptions = {
  /** Maximum tasks, configurations, or versions processed in one bounded batch. */
  batchSize?: number;
  /** Stop before another batch when the caller's deadline reserve is exhausted. */
  shouldStop?: () => boolean;
  /** Abort signal for one Blob delete, bounded by the caller's remaining work budget. */
  getAbortSignal?: () => AbortSignal | undefined;
};

const DEFAULT_BATCH_SIZE = 10;

function positiveBatchSize(value: number | undefined): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : DEFAULT_BATCH_SIZE;
}

async function removeCount(result: PromiseLike<{ rowCount: number | null }>): Promise<number> {
  return (await result).rowCount ?? 0;
}

type KFactoryVersionSelector = Pick<KFactoryDatabase, 'select'>;

function unreferencedContentVersions(db: KFactoryVersionSelector, ownerId: string) {
  return and(
    eq(contentVersions.ownerId, ownerId),
    notExists(
      db
        .select({ id: configurationRevisions.id })
        .from(configurationRevisions)
        .where(eq(configurationRevisions.promptContentId, contentVersions.id))
    ),
    notExists(
      db
        .select({ revisionId: configurationRevisionSkills.revisionId })
        .from(configurationRevisionSkills)
        .where(eq(configurationRevisionSkills.contentId, contentVersions.id))
    ),
    notExists(
      db
        .select({ id: taskRevisions.id })
        .from(taskRevisions)
        .where(eq(taskRevisions.promptContentId, contentVersions.id))
    ),
    notExists(
      db
        .select({ revisionId: taskRevisionMilestones.revisionId })
        .from(taskRevisionMilestones)
        .where(
          or(
            eq(taskRevisionMilestones.planContentId, contentVersions.id),
            eq(taskRevisionMilestones.exitCriteriaContentId, contentVersions.id)
          )
        )
    ),
    notExists(
      db
        .select({ revisionId: taskRevisionUnits.revisionId })
        .from(taskRevisionUnits)
        .where(eq(taskRevisionUnits.descriptionContentId, contentVersions.id))
    ),
    notExists(
      db
        .select({ revisionId: taskRevisionUnitChecklist.revisionId })
        .from(taskRevisionUnitChecklist)
        .where(eq(taskRevisionUnitChecklist.labelContentId, contentVersions.id))
    ),
    notExists(
      db
        .select({ id: documentRevisions.id })
        .from(documentRevisions)
        .where(eq(documentRevisions.contentId, contentVersions.id))
    ),
    notExists(
      db
        .select({ id: kfactoryMessages.id })
        .from(kfactoryMessages)
        .where(eq(kfactoryMessages.bodyContentId, contentVersions.id))
    ),
    notExists(
      db
        .select({ id: handoffRevisions.id })
        .from(handoffRevisions)
        .where(
          or(
            eq(handoffRevisions.summaryContentId, contentVersions.id),
            eq(handoffRevisions.notesContentId, contentVersions.id)
          )
        )
    )
  );
}

function unreferencedInstructionVersions(db: KFactoryVersionSelector, ownerId: string) {
  return and(
    eq(instructionVersions.ownerId, ownerId),
    notExists(
      db
        .select({ attemptId: attemptInstructions.attemptId })
        .from(attemptInstructions)
        .where(eq(attemptInstructions.versionId, instructionVersions.id))
    )
  );
}

async function deleteTaskBatch(db: KFactoryDatabase, taskIds: readonly string[]): Promise<number> {
  const ids = [...taskIds];
  return db.transaction(async tx => {
    let deleted = 0;
    const remove = async (result: PromiseLike<{ rowCount: number | null }>) => {
      deleted += await removeCount(result);
    };
    const ownedTaskRevisions = tx
      .select({ id: taskRevisions.id })
      .from(taskRevisions)
      .where(inArray(taskRevisions.taskId, ids));

    await remove(
      tx.delete(handoffRevisionOutputs).where(inArray(handoffRevisionOutputs.taskId, ids))
    );
    await remove(
      tx.delete(artifactAcknowledgments).where(inArray(artifactAcknowledgments.taskId, ids))
    );
    await remove(tx.delete(artifactAcceptances).where(inArray(artifactAcceptances.taskId, ids)));
    await remove(tx.delete(artifactConsumptions).where(inArray(artifactConsumptions.taskId, ids)));
    await remove(tx.delete(contextLinks).where(inArray(contextLinks.taskId, ids)));
    await remove(tx.delete(handoffRevisions).where(inArray(handoffRevisions.taskId, ids)));
    await remove(tx.delete(handoffs).where(inArray(handoffs.taskId, ids)));
    await remove(tx.delete(artifactPublications).where(inArray(artifactPublications.taskId, ids)));
    await remove(tx.delete(kfactoryMessages).where(inArray(kfactoryMessages.taskId, ids)));
    await remove(tx.delete(documentRevisions).where(inArray(documentRevisions.taskId, ids)));
    await remove(tx.delete(documents).where(inArray(documents.taskId, ids)));
    await remove(
      tx
        .delete(taskRevisionUnitConditions)
        .where(inArray(taskRevisionUnitConditions.revisionId, ownedTaskRevisions))
    );
    await remove(
      tx
        .delete(taskRevisionUnitChecklist)
        .where(inArray(taskRevisionUnitChecklist.revisionId, ownedTaskRevisions))
    );
    await remove(
      tx.delete(taskRevisionUnits).where(inArray(taskRevisionUnits.revisionId, ownedTaskRevisions))
    );
    await remove(
      tx
        .delete(taskRevisionMilestones)
        .where(inArray(taskRevisionMilestones.revisionId, ownedTaskRevisions))
    );
    await remove(tx.delete(taskRevisions).where(inArray(taskRevisions.taskId, ids)));
    await remove(tx.delete(tasks).where(inArray(tasks.id, ids)));

    return deleted;
  });
}

async function deleteConfigurationBatch(
  db: KFactoryDatabase,
  configurationIds: readonly string[]
): Promise<number> {
  const ids = [...configurationIds];
  return db.transaction(async tx => {
    let deleted = 0;
    const remove = async (result: PromiseLike<{ rowCount: number | null }>) => {
      deleted += await removeCount(result);
    };
    const ownedRevisions = tx
      .select({ id: configurationRevisions.id })
      .from(configurationRevisions)
      .where(inArray(configurationRevisions.configurationId, ids));

    await remove(
      tx
        .delete(configurationProfilePublications)
        .where(inArray(configurationProfilePublications.configurationId, ids))
    );
    await remove(
      tx
        .delete(configurationProfileManagedItems)
        .where(inArray(configurationProfileManagedItems.configurationId, ids))
    );
    await remove(
      tx
        .delete(configurationProfileBindings)
        .where(inArray(configurationProfileBindings.configurationId, ids))
    );
    await remove(
      tx
        .delete(configurationRevisionSkills)
        .where(inArray(configurationRevisionSkills.revisionId, ownedRevisions))
    );
    await remove(
      tx.delete(configurationRevisions).where(inArray(configurationRevisions.configurationId, ids))
    );
    await remove(tx.delete(configurations).where(inArray(configurations.id, ids)));

    return deleted;
  });
}

class KFactoryVersionDeleteStopped extends Error {}

async function deleteVersionWithDb(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  params: {
    table: 'content' | 'instruction';
    id: string;
    objectKey: string;
    ownerId: string;
    options: KFactoryUserPurgeOptions;
    partial: { blobsDeleted: number; recordsDeleted: number };
  }
): Promise<{ stopped: boolean; skipped: boolean }> {
  const { table, id, objectKey, ownerId, options, partial } = params;
  try {
    const outcome = await db.transaction(async tx => {
      const deletedRows =
        table === 'content'
          ? await tx
              .delete(contentVersions)
              .where(
                and(
                  eq(contentVersions.id, id),
                  eq(contentVersions.ownerId, ownerId),
                  unreferencedContentVersions(tx, ownerId)
                )
              )
              .returning({ id: contentVersions.id })
          : await tx
              .delete(instructionVersions)
              .where(
                and(
                  eq(instructionVersions.id, id),
                  eq(instructionVersions.ownerId, ownerId),
                  unreferencedInstructionVersions(tx, ownerId)
                )
              )
              .returning({ id: instructionVersions.id });
      if (deletedRows.length === 0) {
        const existing =
          table === 'content'
            ? await tx
                .select({ id: contentVersions.id })
                .from(contentVersions)
                .where(and(eq(contentVersions.id, id), eq(contentVersions.ownerId, ownerId)))
                .limit(1)
            : await tx
                .select({ id: instructionVersions.id })
                .from(instructionVersions)
                .where(
                  and(eq(instructionVersions.id, id), eq(instructionVersions.ownerId, ownerId))
                )
                .limit(1);
        return { skipped: table === 'content' && existing.length > 0, deleted: 0 };
      }

      const signal = options.getAbortSignal?.();
      try {
        await store.delete(objectKey, { signal });
      } catch {
        if (signal?.aborted && options.shouldStop?.() === true) {
          throw new KFactoryVersionDeleteStopped();
        }
        throw new KFactoryBlobPurgeError(partial);
      }
      return { skipped: false, deleted: deletedRows.length };
    });
    if (outcome.deleted > 0) {
      partial.blobsDeleted += 1;
      partial.recordsDeleted += outcome.deleted;
    }
    return { stopped: false, skipped: outcome.skipped };
  } catch (error) {
    if (error instanceof KFactoryVersionDeleteStopped) return { stopped: true, skipped: false };
    throw error;
  }
}

/**
 * Removes owner-scoped Factory rows and unreferenced private Blob objects in bounded, resumable
 * batches. Journal audit rows, `attempt_instructions` pins and pinned instruction history are
 * preserved; content and instruction rows are deleted only after verifying they are unreferenced.
 */
export async function purgeKFactoryUser(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  options: KFactoryUserPurgeOptions = {}
): Promise<KFactoryUserPurgeResult> {
  const batchSize = positiveBatchSize(options.batchSize);
  const shouldStop = () => options.shouldStop?.() === true;
  const partial = { blobsDeleted: 0, recordsDeleted: 0 };
  const result = (hasMore: boolean): KFactoryUserPurgeResult => ({
    ...partial,
    hasMore,
  });

  while (true) {
    if (shouldStop()) return result(true);
    const ownedTasks = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.ownerId, ownerId))
      .orderBy(asc(tasks.createdAt), asc(tasks.id))
      .limit(batchSize);
    if (ownedTasks.length === 0) break;
    partial.recordsDeleted += await deleteTaskBatch(
      db,
      ownedTasks.map(task => task.id)
    );
    if (ownedTasks.length === batchSize) return result(true);
  }

  while (true) {
    if (shouldStop()) return result(true);
    const ownedConfigurations = await db
      .select({ id: configurations.id })
      .from(configurations)
      .where(eq(configurations.ownerId, ownerId))
      .orderBy(asc(configurations.createdAt), asc(configurations.id))
      .limit(batchSize);
    if (ownedConfigurations.length === 0) break;
    partial.recordsDeleted += await deleteConfigurationBatch(
      db,
      ownedConfigurations.map(configuration => configuration.id)
    );
    if (ownedConfigurations.length === batchSize) return result(true);
  }

  while (true) {
    if (shouldStop()) return result(true);
    const candidates = await db
      .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
      .from(contentVersions)
      .where(unreferencedContentVersions(db, ownerId))
      .orderBy(asc(contentVersions.createdAt), asc(contentVersions.id))
      .limit(batchSize);
    if (candidates.length === 0) break;
    for (const candidate of candidates) {
      if (shouldStop()) return result(true);
      const deleted = await deleteVersionWithDb(db, store, {
        table: 'content',
        id: candidate.id,
        objectKey: candidate.objectKey,
        ownerId,
        options,
        partial,
      });
      if (deleted.stopped || deleted.skipped) return result(true);
    }
    if (candidates.length === batchSize) return result(true);
  }

  while (true) {
    if (shouldStop()) return result(true);
    const candidates = await db
      .select({ id: instructionVersions.id, objectKey: instructionVersions.objectKey })
      .from(instructionVersions)
      .where(unreferencedInstructionVersions(db, ownerId))
      .orderBy(asc(instructionVersions.createdAt), asc(instructionVersions.id))
      .limit(batchSize);
    if (candidates.length === 0) break;
    for (const candidate of candidates) {
      if (shouldStop()) return result(true);
      const deleted = await deleteVersionWithDb(db, store, {
        table: 'instruction',
        id: candidate.id,
        objectKey: candidate.objectKey,
        ownerId,
        options,
        partial,
      });
      if (deleted.stopped || deleted.skipped) return result(true);
    }
    if (candidates.length === batchSize) return result(true);
  }

  if (shouldStop()) return result(true);
  const deletedIdempotency = await db.execute(sql`
    DELETE FROM factory.idempotency_records
    WHERE (owner_id, scope, key) IN (
      SELECT owner_id, scope, key
      FROM factory.idempotency_records
      WHERE owner_id = ${ownerId}
      LIMIT ${sql.raw(String(batchSize))}
    )
  `);
  const idempotencyCount =
    (deletedIdempotency as unknown as { rowCount?: number | null }).rowCount ?? 0;
  partial.recordsDeleted += idempotencyCount;
  if (idempotencyCount === batchSize) return result(true);

  if (shouldStop()) return result(true);
  partial.recordsDeleted += await removeCount(
    db.delete(kfactoryAccessGrants).where(eq(kfactoryAccessGrants.userId, ownerId))
  );
  return result(false);
}
