import { and, asc, eq, or, sql } from 'drizzle-orm';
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

export type KFactoryVersionRow = {
  kind: 'content' | 'instruction';
  id: string;
  objectKey: string;
};

/**
 * Whether the user owns any KFactory row. Child tables always hang off one of
 * these owner-keyed tables, so checking them avoids opening private blob storage
 * for users who never used KFactory.
 */
export async function hasKFactoryUserData(db: KFactoryDatabase, userId: string): Promise<boolean> {
  const result = await db.execute<{ has_data: boolean }>(sql`
    select (
      exists(select 1 from ${kfactoryAccessGrants} where ${kfactoryAccessGrants.userId} = ${userId})
      or exists(select 1 from ${kfactoryJournal} where ${kfactoryJournal.ownerId} = ${userId})
      or exists(select 1 from ${instructionVersions} where ${instructionVersions.ownerId} = ${userId})
      or exists(select 1 from ${contentVersions} where ${contentVersions.ownerId} = ${userId})
      or exists(select 1 from ${idempotencyRecords} where ${idempotencyRecords.ownerId} = ${userId})
      or exists(select 1 from ${configurations} where ${configurations.ownerId} = ${userId})
      or exists(select 1 from ${configurationProfileBindings} where ${configurationProfileBindings.ownerId} = ${userId})
      or exists(select 1 from ${configurationProfilePublications} where ${configurationProfilePublications.ownerId} = ${userId})
      or exists(select 1 from ${tasks} where ${tasks.ownerId} = ${userId})
      or exists(select 1 from ${documents} where ${documents.ownerId} = ${userId})
      or exists(select 1 from ${kfactoryMessages} where ${kfactoryMessages.ownerId} = ${userId})
      or exists(select 1 from ${artifactPublications} where ${artifactPublications.ownerId} = ${userId})
      or exists(select 1 from ${artifactAcceptances} where ${artifactAcceptances.ownerId} = ${userId})
      or exists(select 1 from ${artifactConsumptions} where ${artifactConsumptions.ownerId} = ${userId})
      or exists(select 1 from ${artifactAcknowledgments} where ${artifactAcknowledgments.ownerId} = ${userId})
      or exists(select 1 from ${handoffs} where ${handoffs.ownerId} = ${userId})
      or exists(select 1 from ${contextLinks} where ${contextLinks.ownerId} = ${userId})
    ) as has_data
  `);
  const rows = result.rows as { has_data: boolean }[];
  return rows[0]?.has_data === true;
}

/**
 * Deletes every non-blob KFactory row owned by `userId` in FK-safe order and
 * fences the user's content and instruction versions as abandoned. Runs in one
 * transaction so the returned version rows are safe for the caller to drain
 * blob-by-blob afterwards without holding database locks across network calls.
 */
export async function deleteKFactoryUserRecords(
  db: KFactoryDatabase,
  userId: string
): Promise<number> {
  return db.transaction(async tx => {
    await tx
      .update(contentVersions)
      .set({ state: 'abandoned' })
      .where(eq(contentVersions.ownerId, userId));
    await tx
      .update(instructionVersions)
      .set({ state: 'abandoned' })
      .where(eq(instructionVersions.ownerId, userId));

    const ownedTaskIds = sql`(select ${tasks.id} from ${tasks} where ${tasks.ownerId} = ${userId})`;
    const ownedTaskRevisionIds = sql`(select ${taskRevisions.id} from ${taskRevisions} where ${taskRevisions.taskId} in ${ownedTaskIds})`;
    const ownedDocumentIds = sql`(select ${documents.id} from ${documents} where ${documents.ownerId} = ${userId})`;
    const ownedConfigurationIds = sql`(select ${configurations.id} from ${configurations} where ${configurations.ownerId} = ${userId})`;
    const ownedConfigurationRevisionIds = sql`(select ${configurationRevisions.id} from ${configurationRevisions} where ${configurationRevisions.configurationId} in ${ownedConfigurationIds})`;
    const ownedHandoffIds = sql`(select ${handoffs.id} from ${handoffs} where ${handoffs.ownerId} = ${userId})`;
    const ownedHandoffRevisionIds = sql`(select ${handoffRevisions.id} from ${handoffRevisions} where ${handoffRevisions.handoffId} in ${ownedHandoffIds})`;
    const ownedInstructionVersionIds = sql`(select ${instructionVersions.id} from ${instructionVersions} where ${instructionVersions.ownerId} = ${userId})`;
    const ownedOrLinkedBindingConfigurationIds = sql`(
      select ${configurationProfileBindings.configurationId}
      from ${configurationProfileBindings}
      where ${configurationProfileBindings.ownerId} = ${userId}
         or ${configurationProfileBindings.configurationId} in ${ownedConfigurationIds}
    )`;

    let deleted = 0;
    const remove = async (query: PromiseLike<{ rowCount: number | null }>) => {
      const result = await query;
      deleted += result.rowCount ?? 0;
    };

    await remove(
      tx
        .delete(attemptInstructions)
        .where(sql`${attemptInstructions.versionId} in ${ownedInstructionVersionIds}`)
    );
    await remove(
      tx.delete(artifactAcknowledgments).where(eq(artifactAcknowledgments.ownerId, userId))
    );
    await remove(tx.delete(artifactConsumptions).where(eq(artifactConsumptions.ownerId, userId)));
    await remove(tx.delete(artifactAcceptances).where(eq(artifactAcceptances.ownerId, userId)));
    await remove(tx.delete(contextLinks).where(eq(contextLinks.ownerId, userId)));
    await remove(
      tx
        .delete(handoffRevisionOutputs)
        .where(sql`${handoffRevisionOutputs.revisionId} in ${ownedHandoffRevisionIds}`)
    );
    await remove(
      tx.delete(handoffRevisions).where(sql`${handoffRevisions.handoffId} in ${ownedHandoffIds}`)
    );
    await remove(tx.delete(kfactoryMessages).where(eq(kfactoryMessages.ownerId, userId)));
    await remove(tx.delete(handoffs).where(eq(handoffs.ownerId, userId)));
    await remove(tx.delete(artifactPublications).where(eq(artifactPublications.ownerId, userId)));
    await remove(
      tx
        .delete(taskRevisionUnitChecklist)
        .where(sql`${taskRevisionUnitChecklist.revisionId} in ${ownedTaskRevisionIds}`)
    );
    await remove(
      tx
        .delete(taskRevisionUnitConditions)
        .where(sql`${taskRevisionUnitConditions.revisionId} in ${ownedTaskRevisionIds}`)
    );
    await remove(
      tx
        .delete(taskRevisionUnits)
        .where(sql`${taskRevisionUnits.revisionId} in ${ownedTaskRevisionIds}`)
    );
    await remove(
      tx
        .delete(taskRevisionMilestones)
        .where(sql`${taskRevisionMilestones.revisionId} in ${ownedTaskRevisionIds}`)
    );
    await remove(
      tx
        .delete(documentRevisions)
        .where(sql`${documentRevisions.documentId} in ${ownedDocumentIds}`)
    );
    await remove(tx.delete(documents).where(eq(documents.ownerId, userId)));
    await remove(tx.delete(taskRevisions).where(sql`${taskRevisions.taskId} in ${ownedTaskIds}`));
    await remove(tx.delete(tasks).where(eq(tasks.ownerId, userId)));
    await remove(
      tx
        .delete(configurationProfilePublications)
        .where(
          or(
            eq(configurationProfilePublications.ownerId, userId),
            sql`${configurationProfilePublications.configurationId} in ${ownedOrLinkedBindingConfigurationIds}`
          )
        )
    );
    await remove(
      tx
        .delete(configurationProfileManagedItems)
        .where(
          sql`${configurationProfileManagedItems.configurationId} in ${ownedOrLinkedBindingConfigurationIds}`
        )
    );
    await remove(
      tx
        .delete(configurationProfileBindings)
        .where(
          sql`${configurationProfileBindings.configurationId} in ${ownedOrLinkedBindingConfigurationIds}`
        )
    );
    await remove(
      tx
        .delete(configurationRevisionSkills)
        .where(sql`${configurationRevisionSkills.revisionId} in ${ownedConfigurationRevisionIds}`)
    );
    await remove(
      tx
        .delete(configurationRevisions)
        .where(sql`${configurationRevisions.configurationId} in ${ownedConfigurationIds}`)
    );
    await remove(tx.delete(configurations).where(eq(configurations.ownerId, userId)));
    await remove(tx.delete(idempotencyRecords).where(eq(idempotencyRecords.ownerId, userId)));
    await remove(tx.delete(kfactoryJournal).where(eq(kfactoryJournal.ownerId, userId)));
    await remove(tx.delete(kfactoryAccessGrants).where(eq(kfactoryAccessGrants.userId, userId)));

    return deleted;
  });
}

export async function listKFactoryVersionRows(
  db: KFactoryDatabase,
  userId: string,
  limit: number
): Promise<KFactoryVersionRow[]> {
  if (limit <= 0) return [];
  const contentRows = await db
    .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
    .from(contentVersions)
    .where(eq(contentVersions.ownerId, userId))
    .orderBy(asc(contentVersions.createdAt), asc(contentVersions.id))
    .limit(limit);
  const rows: KFactoryVersionRow[] = contentRows.map(row => ({
    kind: 'content' as const,
    ...row,
  }));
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

export async function deleteKFactoryVersionRow(
  db: KFactoryDatabase,
  userId: string,
  row: KFactoryVersionRow
): Promise<void> {
  if (row.kind === 'content') {
    await db
      .delete(contentVersions)
      .where(and(eq(contentVersions.id, row.id), eq(contentVersions.ownerId, userId)));
    return;
  }
  await db
    .delete(instructionVersions)
    .where(and(eq(instructionVersions.id, row.id), eq(instructionVersions.ownerId, userId)));
}
