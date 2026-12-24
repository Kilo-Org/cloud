import { eq, inArray, or } from 'drizzle-orm';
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
  deletedRows: number;
  deletedBlobs: number;
};

function taskIdsForOwner(tx: KFactoryTransaction, ownerId: string) {
  return tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.ownerId, ownerId));
}

function taskRevisionIdsForOwner(tx: KFactoryTransaction, ownerId: string) {
  return tx
    .select({ id: taskRevisions.id })
    .from(taskRevisions)
    .where(inArray(taskRevisions.taskId, taskIdsForOwner(tx, ownerId)));
}

function configurationIdsForOwner(tx: KFactoryTransaction, ownerId: string) {
  return tx
    .select({ id: configurations.id })
    .from(configurations)
    .where(eq(configurations.ownerId, ownerId));
}

function configurationRevisionIdsForOwner(tx: KFactoryTransaction, ownerId: string) {
  return tx
    .select({ id: configurationRevisions.id })
    .from(configurationRevisions)
    .where(inArray(configurationRevisions.configurationId, configurationIdsForOwner(tx, ownerId)));
}

function contentVersionIdsForOwner(tx: KFactoryTransaction, ownerId: string) {
  return tx
    .select({ id: contentVersions.id })
    .from(contentVersions)
    .where(eq(contentVersions.ownerId, ownerId));
}

function instructionVersionIdsForOwner(tx: KFactoryTransaction, ownerId: string) {
  return tx
    .select({ id: instructionVersions.id })
    .from(instructionVersions)
    .where(eq(instructionVersions.ownerId, ownerId));
}

async function deleteOwnerRows(tx: KFactoryTransaction, ownerId: string): Promise<number> {
  let deletedRows = 0;
  async function remove(result: PromiseLike<{ rowCount: number | null }>) {
    const outcome = await result;
    deletedRows += outcome.rowCount ?? 0;
  }

  // Instruction blobs were deleted before this transaction; remove their pins first.
  await remove(
    tx
      .delete(attemptInstructions)
      .where(inArray(attemptInstructions.versionId, instructionVersionIdsForOwner(tx, ownerId)))
  );

  // Messages and artifact/handoff graphs reference tasks, documents, and content.
  await remove(tx.delete(kfactoryMessages).where(eq(kfactoryMessages.ownerId, ownerId)));
  await remove(
    tx.delete(artifactAcknowledgments).where(eq(artifactAcknowledgments.ownerId, ownerId))
  );
  await remove(tx.delete(artifactConsumptions).where(eq(artifactConsumptions.ownerId, ownerId)));
  await remove(tx.delete(artifactAcceptances).where(eq(artifactAcceptances.ownerId, ownerId)));
  await remove(
    tx
      .delete(handoffRevisionOutputs)
      .where(inArray(handoffRevisionOutputs.taskId, taskIdsForOwner(tx, ownerId)))
  );
  await remove(
    tx
      .delete(handoffRevisions)
      .where(inArray(handoffRevisions.taskId, taskIdsForOwner(tx, ownerId)))
  );
  await remove(tx.delete(handoffs).where(eq(handoffs.ownerId, ownerId)));
  await remove(tx.delete(contextLinks).where(eq(contextLinks.ownerId, ownerId)));
  await remove(tx.delete(artifactPublications).where(eq(artifactPublications.ownerId, ownerId)));

  // Document revisions reference documents, whose current_revision_id FK is deferred.
  await remove(
    tx
      .delete(documentRevisions)
      .where(
        inArray(
          documentRevisions.documentId,
          tx.select({ id: documents.id }).from(documents).where(eq(documents.ownerId, ownerId))
        )
      )
  );
  await remove(tx.delete(documents).where(eq(documents.ownerId, ownerId)));

  // Task revision children reference task revisions and content (deferred current revision FK).
  await remove(
    tx
      .delete(taskRevisionUnitConditions)
      .where(inArray(taskRevisionUnitConditions.revisionId, taskRevisionIdsForOwner(tx, ownerId)))
  );
  await remove(
    tx
      .delete(taskRevisionUnitChecklist)
      .where(inArray(taskRevisionUnitChecklist.revisionId, taskRevisionIdsForOwner(tx, ownerId)))
  );
  await remove(
    tx
      .delete(taskRevisionUnits)
      .where(inArray(taskRevisionUnits.revisionId, taskRevisionIdsForOwner(tx, ownerId)))
  );
  await remove(
    tx
      .delete(taskRevisionMilestones)
      .where(inArray(taskRevisionMilestones.revisionId, taskRevisionIdsForOwner(tx, ownerId)))
  );
  await remove(
    tx.delete(taskRevisions).where(inArray(taskRevisions.taskId, taskIdsForOwner(tx, ownerId)))
  );
  await remove(tx.delete(tasks).where(eq(tasks.ownerId, ownerId)));

  // Profile bindings gate configuration revisions; configurations defer current_revision_id.
  await remove(
    tx
      .delete(configurationProfileManagedItems)
      .where(
        inArray(
          configurationProfileManagedItems.configurationId,
          tx
            .select({ id: configurationProfileBindings.configurationId })
            .from(configurationProfileBindings)
            .where(eq(configurationProfileBindings.ownerId, ownerId))
        )
      )
  );
  await remove(
    tx
      .delete(configurationProfilePublications)
      .where(eq(configurationProfilePublications.ownerId, ownerId))
  );
  await remove(
    tx.delete(configurationProfileBindings).where(eq(configurationProfileBindings.ownerId, ownerId))
  );
  await remove(
    tx
      .delete(configurationRevisionSkills)
      .where(
        or(
          inArray(
            configurationRevisionSkills.revisionId,
            configurationRevisionIdsForOwner(tx, ownerId)
          ),
          inArray(configurationRevisionSkills.contentId, contentVersionIdsForOwner(tx, ownerId))
        )
      )
  );
  await remove(
    tx
      .delete(configurationRevisions)
      .where(inArray(configurationRevisions.configurationId, configurationIdsForOwner(tx, ownerId)))
  );
  await remove(tx.delete(configurations).where(eq(configurations.ownerId, ownerId)));

  await remove(tx.delete(contentVersions).where(eq(contentVersions.ownerId, ownerId)));
  await remove(tx.delete(instructionVersions).where(eq(instructionVersions.ownerId, ownerId)));
  await remove(tx.delete(kfactoryAccessGrants).where(eq(kfactoryAccessGrants.userId, ownerId)));
  await remove(tx.delete(kfactoryJournal).where(eq(kfactoryJournal.ownerId, ownerId)));
  await remove(tx.delete(idempotencyRecords).where(eq(idempotencyRecords.ownerId, ownerId)));

  return deletedRows;
}

/**
 * Erases every user-owned Factory database row and private blob object.
 * Blob objects are deleted before the version rows so a storage failure leaves the
 * metadata in place for an idempotent retry.
 */
export async function eraseKFactoryUserData(
  ownerId: string,
  deps: { db: KFactoryDatabase; store: KFactoryBlobStore }
): Promise<KFactoryErasureResult> {
  const [instructionKeys, contentKeys] = await Promise.all([
    deps.db
      .select({ key: instructionVersions.objectKey })
      .from(instructionVersions)
      .where(eq(instructionVersions.ownerId, ownerId)),
    deps.db
      .select({ key: contentVersions.objectKey })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId)),
  ]);
  const keys = [...instructionKeys, ...contentKeys].map(row => row.key);
  for (const key of keys) {
    await deps.store.delete(key);
  }

  const deletedRows = await deps.db.transaction(tx => deleteOwnerRows(tx, ownerId));
  return { deletedRows, deletedBlobs: keys.length };
}
