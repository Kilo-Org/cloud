import { eq, inArray } from 'drizzle-orm';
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

export class KFactoryBlobPurgeError extends Error {
  constructor() {
    super('KFactory user blob purge failed');
    this.name = 'KFactoryBlobPurgeError';
  }
}

export type KFactoryUserPurgeResult = {
  blobsDeleted: number;
  recordsDeleted: number;
};

/**
 * Deletes every Factory record and private Blob object owned by one user.
 *
 * Blob objects are deleted before the database transaction so a Blob failure leaves the
 * owning rows in place for a later retry. Rows are removed in foreign-key-safe order inside a
 * single transaction; the schema's deferred current-revision foreign keys are checked at commit.
 */
export async function purgeKFactoryUser(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string
): Promise<KFactoryUserPurgeResult> {
  const contentKeys = await db
    .select({ key: contentVersions.objectKey })
    .from(contentVersions)
    .where(eq(contentVersions.ownerId, ownerId));
  const instructionKeys = await db
    .select({ key: instructionVersions.objectKey })
    .from(instructionVersions)
    .where(eq(instructionVersions.ownerId, ownerId));

  let blobsDeleted = 0;
  try {
    for (const row of [...contentKeys, ...instructionKeys]) {
      await store.delete(row.key);
      blobsDeleted += 1;
    }
  } catch {
    throw new KFactoryBlobPurgeError();
  }

  const recordsDeleted = await db.transaction(async tx => {
    const ownedTasks = tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.ownerId, ownerId));
    const ownedTaskRevisions = tx
      .select({ id: taskRevisions.id })
      .from(taskRevisions)
      .where(inArray(taskRevisions.taskId, ownedTasks));
    const ownedConfigurations = tx
      .select({ id: configurations.id })
      .from(configurations)
      .where(eq(configurations.ownerId, ownerId));
    const ownedConfigurationRevisions = tx
      .select({ id: configurationRevisions.id })
      .from(configurationRevisions)
      .where(inArray(configurationRevisions.configurationId, ownedConfigurations));
    const ownedInstructions = tx
      .select({ id: instructionVersions.id })
      .from(instructionVersions)
      .where(eq(instructionVersions.ownerId, ownerId));

    let deleted = 0;
    const remove = async (result: PromiseLike<{ rowCount: number | null }>) => {
      deleted += (await result).rowCount ?? 0;
    };

    await remove(
      tx.delete(handoffRevisionOutputs).where(inArray(handoffRevisionOutputs.taskId, ownedTasks))
    );
    await remove(
      tx.delete(artifactAcknowledgments).where(eq(artifactAcknowledgments.ownerId, ownerId))
    );
    await remove(tx.delete(artifactAcceptances).where(eq(artifactAcceptances.ownerId, ownerId)));
    await remove(tx.delete(artifactConsumptions).where(eq(artifactConsumptions.ownerId, ownerId)));
    await remove(tx.delete(contextLinks).where(eq(contextLinks.ownerId, ownerId)));
    await remove(tx.delete(handoffRevisions).where(inArray(handoffRevisions.taskId, ownedTasks)));
    await remove(tx.delete(handoffs).where(eq(handoffs.ownerId, ownerId)));
    await remove(tx.delete(artifactPublications).where(eq(artifactPublications.ownerId, ownerId)));
    await remove(tx.delete(kfactoryMessages).where(eq(kfactoryMessages.ownerId, ownerId)));
    await remove(tx.delete(documentRevisions).where(inArray(documentRevisions.taskId, ownedTasks)));
    await remove(tx.delete(documents).where(eq(documents.ownerId, ownerId)));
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
    await remove(tx.delete(taskRevisions).where(inArray(taskRevisions.taskId, ownedTasks)));
    await remove(tx.delete(tasks).where(eq(tasks.ownerId, ownerId)));
    await remove(
      tx
        .delete(configurationProfileManagedItems)
        .where(
          inArray(
            configurationProfileManagedItems.configurationId,
            tx
              .select({ configurationId: configurationProfileBindings.configurationId })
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
      tx
        .delete(configurationProfileBindings)
        .where(eq(configurationProfileBindings.ownerId, ownerId))
    );
    await remove(
      tx
        .delete(configurationRevisionSkills)
        .where(inArray(configurationRevisionSkills.revisionId, ownedConfigurationRevisions))
    );
    await remove(
      tx
        .delete(configurationRevisions)
        .where(inArray(configurationRevisions.configurationId, ownedConfigurations))
    );
    await remove(tx.delete(configurations).where(eq(configurations.ownerId, ownerId)));
    await remove(tx.delete(contentVersions).where(eq(contentVersions.ownerId, ownerId)));
    await remove(
      tx
        .delete(attemptInstructions)
        .where(inArray(attemptInstructions.versionId, ownedInstructions))
    );
    await remove(tx.delete(instructionVersions).where(eq(instructionVersions.ownerId, ownerId)));
    await remove(tx.delete(idempotencyRecords).where(eq(idempotencyRecords.ownerId, ownerId)));
    await remove(tx.delete(kfactoryJournal).where(eq(kfactoryJournal.ownerId, ownerId)));
    await remove(tx.delete(kfactoryAccessGrants).where(eq(kfactoryAccessGrants.userId, ownerId)));

    return deleted;
  });

  return { blobsDeleted, recordsDeleted };
}
