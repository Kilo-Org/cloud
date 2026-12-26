import { sql, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { userIdKeyedAbsenceOutcome } from '@/lib/user/deletion-queue/deletion-subject';
import {
  continueIfLowTime,
  incrementProcessed,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import type {
  DeletionHandlerContext,
  DeletionHandlerOutcome,
} from '@/lib/user/deletion-queue/deletion-types';
import type { KFactoryDatabase } from '@/lib/kfactory/database';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';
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

type BlobDrainResult =
  | { kind: 'drained'; progress: UserDeletionTaskProgress | undefined }
  | DeletionHandlerOutcome;

/**
 * Deletes every user-owned Factory row except the blob-backed content and
 * instruction versions, which are drained separately so their private blob
 * objects can be removed before the matching rows.
 *
 * The order is leaf-to-root for non-deferred foreign keys. The circular
 * `current_revision_id` foreign keys on tasks, documents, and handoffs are
 * deferred, so the whole batch runs in one transaction.
 */
function userDeleteStatements(userId: string): SQL[] {
  const ownedTaskIds = sql`(select ${tasks.id} from ${tasks} where ${tasks.ownerId} = ${userId})`;
  const ownedTaskRevisionIds = sql`(select ${taskRevisions.id} from ${taskRevisions} where ${taskRevisions.taskId} in ${ownedTaskIds})`;
  const ownedConfigurationIds = sql`(select ${configurations.id} from ${configurations} where ${configurations.ownerId} = ${userId})`;
  const ownedConfigurationRevisionIds = sql`(select ${configurationRevisions.id} from ${configurationRevisions} where ${configurationRevisions.configurationId} in ${ownedConfigurationIds})`;
  const ownedHandoffIds = sql`(select ${handoffs.id} from ${handoffs} where ${handoffs.ownerId} = ${userId})`;
  const ownedDocumentIds = sql`(select ${documents.id} from ${documents} where ${documents.ownerId} = ${userId})`;
  const ownedInstructionIds = sql`(select ${instructionVersions.id} from ${instructionVersions} where ${instructionVersions.ownerId} = ${userId})`;

  return [
    sql`delete from ${attemptInstructions} where ${attemptInstructions.versionId} in ${ownedInstructionIds}`,
    sql`delete from ${taskRevisionUnitConditions} where ${taskRevisionUnitConditions.revisionId} in ${ownedTaskRevisionIds}`,
    sql`delete from ${taskRevisionUnitChecklist} where ${taskRevisionUnitChecklist.revisionId} in ${ownedTaskRevisionIds}`,
    sql`delete from ${taskRevisionUnits} where ${taskRevisionUnits.revisionId} in ${ownedTaskRevisionIds}`,
    sql`delete from ${taskRevisionMilestones} where ${taskRevisionMilestones.revisionId} in ${ownedTaskRevisionIds}`,
    sql`delete from ${handoffRevisionOutputs} where ${handoffRevisionOutputs.revisionId} in (select ${handoffRevisions.id} from ${handoffRevisions} where ${handoffRevisions.handoffId} in ${ownedHandoffIds})`,
    sql`delete from ${artifactAcknowledgments} where ${artifactAcknowledgments.ownerId} = ${userId}`,
    sql`delete from ${artifactConsumptions} where ${artifactConsumptions.ownerId} = ${userId}`,
    sql`delete from ${artifactAcceptances} where ${artifactAcceptances.ownerId} = ${userId}`,
    sql`delete from ${contextLinks} where ${contextLinks.ownerId} = ${userId}`,
    sql`delete from ${manualAssertions} where ${manualAssertions.ownerId} = ${userId}`,
    sql`delete from ${artifactPublications} where ${artifactPublications.ownerId} = ${userId}`,
    sql`delete from ${handoffRevisions} where ${handoffRevisions.handoffId} in ${ownedHandoffIds}`,
    sql`delete from ${handoffs} where ${handoffs.ownerId} = ${userId}`,
    sql`delete from ${kfactoryMessages} where ${kfactoryMessages.ownerId} = ${userId}`,
    sql`delete from ${documentRevisions} where ${documentRevisions.documentId} in ${ownedDocumentIds}`,
    sql`delete from ${documents} where ${documents.ownerId} = ${userId}`,
    sql`delete from ${configurationProfileManagedItems} where ${configurationProfileManagedItems.configurationId} in (select ${configurationProfileBindings.configurationId} from ${configurationProfileBindings} where ${configurationProfileBindings.ownerId} = ${userId})`,
    sql`delete from ${configurationProfilePublications} where ${configurationProfilePublications.ownerId} = ${userId}`,
    sql`delete from ${configurationProfileBindings} where ${configurationProfileBindings.ownerId} = ${userId}`,
    sql`delete from ${taskRevisions} where ${taskRevisions.taskId} in ${ownedTaskIds}`,
    sql`delete from ${tasks} where ${tasks.ownerId} = ${userId}`,
    sql`delete from ${configurationRevisionSkills} where ${configurationRevisionSkills.revisionId} in ${ownedConfigurationRevisionIds}`,
    sql`delete from ${configurationRevisions} where ${configurationRevisions.configurationId} in ${ownedConfigurationIds}`,
    sql`delete from ${configurations} where ${configurations.ownerId} = ${userId}`,
    sql`delete from ${idempotencyRecords} where ${idempotencyRecords.ownerId} = ${userId}`,
    sql`delete from ${kfactoryJournal} where ${kfactoryJournal.ownerId} = ${userId} or (${kfactoryJournal.actorKind} = 'user' and ${kfactoryJournal.actor} = ${userId})`,
    sql`delete from ${kfactoryAccessGrants} where ${kfactoryAccessGrants.userId} = ${userId}`,
  ];
}

async function drainBlobTable(params: {
  db: KFactoryDatabase;
  getStore: () => Promise<KFactoryBlobStore>;
  table: PgTable;
  idColumn: PgColumn;
  ownerColumn: PgColumn;
  keyPrefix: 'content' | 'instructions';
  userId: string;
  context: DeletionHandlerContext;
  progress: UserDeletionTaskProgress | undefined;
  updateProgress: (progress: UserDeletionTaskProgress | undefined) => void;
}): Promise<BlobDrainResult> {
  let progress = params.progress;

  while (true) {
    const stop = continueIfLowTime(params.context, progress);
    if (stop) return stop;

    const selected = await params.db.execute(sql`
      select ${params.idColumn} as id
      from ${params.table}
      where ${params.ownerColumn} = ${params.userId}
      order by ${params.idColumn} asc
      limit ${USER_DELETION_RESOURCE_BATCH_SIZE}
    `);
    const ids = selected.rows.map(row => String(row.id));
    if (ids.length === 0) return { kind: 'drained', progress };

    const store = await params.getStore();
    // Storage deletion precedes the row deletion so a storage failure leaves
    // the rows in place for an idempotent retry and never orphans an object.
    for (const id of ids) {
      await store.delete(`${params.keyPrefix}/${id}`);
    }

    const deleted = await params.db.execute(sql`
      delete from ${params.table}
      where ${params.ownerColumn} = ${params.userId}
        and ${params.idColumn} in (${sql.join(
          ids.map(id => sql`${id}`),
          sql`, `
        )})
    `);
    const deletedCount = deleted.rowCount ?? 0;
    if (deletedCount > 0) {
      progress = incrementProcessed(progress, deletedCount);
      params.updateProgress(progress);
    }
  }
}

export const handleFactoryData: DeletionHandler = async ({ request, step, context }) => {
  const absence = userIdKeyedAbsenceOutcome(request);
  if (absence) return absence;
  if (!kfactoryEnabled()) return { kind: 'not_applicable' };

  const userId = request.user_id;
  if (!userId) return { kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' };

  const stop = continueIfLowTime(context, step.progress_json);
  if (stop) return stop;

  let progress: UserDeletionTaskProgress | undefined = step.progress_json;
  try {
    return await withKFactoryDatabase(async db => {
      const deleted = await db.transaction(async tx => {
        let count = 0;
        for (const statement of userDeleteStatements(userId)) {
          const result = await tx.execute(statement);
          count += result.rowCount ?? 0;
        }
        return count;
      });
      if (deleted > 0) progress = incrementProcessed(progress, deleted);

      let store: KFactoryBlobStore | undefined;
      const getStore = async (): Promise<KFactoryBlobStore> => {
        if (!store) store = await kfactoryBlobStore();
        return store;
      };

      const updateProgress = (next: UserDeletionTaskProgress | undefined) => {
        progress = next;
      };

      const content = await drainBlobTable({
        db,
        getStore,
        table: contentVersions,
        idColumn: contentVersions.id,
        ownerColumn: contentVersions.ownerId,
        keyPrefix: 'content',
        userId,
        context,
        progress,
        updateProgress,
      });
      if (content.kind !== 'drained') return content;
      progress = content.progress;

      const instructions = await drainBlobTable({
        db,
        getStore,
        table: instructionVersions,
        idColumn: instructionVersions.id,
        ownerColumn: instructionVersions.ownerId,
        keyPrefix: 'instructions',
        userId,
        context,
        progress,
        updateProgress,
      });
      if (instructions.kind !== 'drained') return instructions;
      progress = instructions.progress;

      if ((progress?.processed_count ?? 0) === 0) return { kind: 'not_applicable' };
      return { kind: 'succeeded', progress };
    });
  } catch {
    return {
      kind: 'retry',
      errorCode: 'factory_data_cleanup_failed',
      httpStatusClass: 'error',
      progress,
    };
  }
};
