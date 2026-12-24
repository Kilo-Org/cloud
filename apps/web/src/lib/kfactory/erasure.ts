import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import { contentVersions, instructionVersions } from './schema';
import type { KFactoryBlobStore } from './blob-store';

export type KFactoryErasureResult =
  | { kind: 'not_applicable' }
  | { kind: 'continue'; processedCount: number }
  | { kind: 'erased'; processedCount: number };

export class KFactoryBlobDeleteError extends Error {
  constructor(cause: unknown) {
    super('KFactory blob deletion failed', { cause });
    this.name = 'KFactoryBlobDeleteError';
  }
}

export class KFactoryErasureDatabaseError extends Error {
  constructor(cause: unknown) {
    super('KFactory database deletion failed', { cause });
    this.name = 'KFactoryErasureDatabaseError';
  }
}

type KFactoryBlobRow = {
  kind: 'content' | 'instruction';
  id: string;
  objectKey: string;
  createdAt: Date;
};

type KFactoryUserData = {
  hasData: boolean;
  blobRows: KFactoryBlobRow[];
};

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function findKFactoryUserData(
  db: KFactoryDatabase,
  ownerId: string
): Promise<KFactoryUserData> {
  const [content, instructions] = await Promise.all([
    db
      .select({
        id: contentVersions.id,
        objectKey: contentVersions.objectKey,
        createdAt: contentVersions.createdAt,
      })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId)),
    db
      .select({
        id: instructionVersions.id,
        objectKey: instructionVersions.objectKey,
        createdAt: instructionVersions.createdAt,
      })
      .from(instructionVersions)
      .where(eq(instructionVersions.ownerId, ownerId)),
  ]);

  const result = await db.execute(sql`
    select (
      exists(select 1 from factory.access_grants where user_id = ${ownerId})
      or exists(
        select 1 from factory.journal
        where owner_id = ${ownerId}
          or (owner_id is null and actor_kind = 'user' and actor = ${ownerId})
      )
      or exists(select 1 from factory.idempotency_records where owner_id = ${ownerId})
      or exists(select 1 from factory.configurations where owner_id = ${ownerId})
      or exists(select 1 from factory.configuration_profile_bindings where owner_id = ${ownerId})
      or exists(select 1 from factory.configuration_profile_publications where owner_id = ${ownerId})
      or exists(select 1 from factory.tasks where owner_id = ${ownerId})
      or exists(select 1 from factory.documents where owner_id = ${ownerId})
      or exists(select 1 from factory.artifact_publications where owner_id = ${ownerId})
      or exists(select 1 from factory.artifact_acceptances where owner_id = ${ownerId})
      or exists(select 1 from factory.artifact_consumptions where owner_id = ${ownerId})
      or exists(select 1 from factory.artifact_acknowledgments where owner_id = ${ownerId})
      or exists(select 1 from factory.handoffs where owner_id = ${ownerId})
      or exists(select 1 from factory.context_links where owner_id = ${ownerId})
      or exists(select 1 from factory.messages where owner_id = ${ownerId})
    ) as has_data
  `);
  const hasData = Boolean((result.rows[0] as { has_data?: boolean } | undefined)?.has_data);
  const blobRows: KFactoryBlobRow[] = [
    ...content.map(row => ({ kind: 'content' as const, ...row })),
    ...instructions.map(row => ({ kind: 'instruction' as const, ...row })),
  ].sort(
    (left, right) =>
      left.createdAt.getTime() - right.createdAt.getTime() ||
      compareText(left.kind, right.kind) ||
      compareText(left.id, right.id)
  );

  return {
    hasData: hasData || blobRows.length > 0,
    blobRows,
  };
}

async function deleteWhere(tx: KFactoryTransaction, table: string, where: SQL): Promise<number> {
  const result = await tx.execute(
    sql`delete from ${sql.identifier('factory')}.${sql.identifier(table)} where ${where}`
  );
  return Number(result.rowCount ?? 0);
}

async function deleteKFactoryUserDependents(
  tx: KFactoryTransaction,
  ownerId: string
): Promise<number> {
  const tasksOwned = sql`select id from factory.tasks where owner_id = ${ownerId}`;
  const configsOwned = sql`select id from factory.configurations where owner_id = ${ownerId}`;
  const configRevisionsOwned = sql`
    select id from factory.configuration_revisions
    where configuration_id in (${configsOwned})
  `;
  const taskRevisionsOwned = sql`
    select id from factory.task_revisions where task_id in (${tasksOwned})
  `;
  const handoffRevisionsOwned = sql`
    select id from factory.handoff_revisions
    where handoff_id in (select id from factory.handoffs where owner_id = ${ownerId})
       or task_id in (${tasksOwned})
  `;
  const documentsOwned = sql`
    select id from factory.documents
    where owner_id = ${ownerId} or task_id in (${tasksOwned})
  `;

  let total = 0;
  const del = async (table: string, where: SQL) => {
    total += await deleteWhere(tx, table, where);
  };

  await del('handoff_revision_outputs', sql`revision_id in (${handoffRevisionsOwned})`);
  await del('artifact_acknowledgments', sql`owner_id = ${ownerId}`);
  await del('artifact_consumptions', sql`owner_id = ${ownerId}`);
  await del('artifact_acceptances', sql`owner_id = ${ownerId}`);
  await del('context_links', sql`owner_id = ${ownerId}`);
  await del('handoff_revisions', sql`id in (${handoffRevisionsOwned})`);
  await del('handoffs', sql`owner_id = ${ownerId}`);
  await tx.execute(sql`
    update factory.artifact_publications
    set supersedes_publication_id = null
    where owner_id = ${ownerId}
  `);
  await del('artifact_publications', sql`owner_id = ${ownerId}`);
  await del('messages', sql`owner_id = ${ownerId}`);
  await del('task_revision_unit_checklist', sql`revision_id in (${taskRevisionsOwned})`);
  await del('task_revision_unit_conditions', sql`revision_id in (${taskRevisionsOwned})`);
  await del('task_revision_units', sql`revision_id in (${taskRevisionsOwned})`);
  await del('task_revision_milestones', sql`revision_id in (${taskRevisionsOwned})`);
  await del('task_revisions', sql`task_id in (${tasksOwned})`);
  await del('document_revisions', sql`document_id in (${documentsOwned})`);
  await del('documents', sql`id in (${documentsOwned})`);
  await del('tasks', sql`owner_id = ${ownerId}`);
  await del(
    'configuration_profile_managed_items',
    sql`configuration_id in (
      select configuration_id from factory.configuration_profile_bindings
      where owner_id = ${ownerId} or configuration_id in (${configsOwned})
      union
      select configuration_id from factory.configuration_profile_publications
      where owner_id = ${ownerId} or configuration_id in (${configsOwned})
    )`
  );
  await del(
    'configuration_profile_publications',
    sql`owner_id = ${ownerId} or configuration_id in (${configsOwned})`
  );
  await del(
    'configuration_profile_bindings',
    sql`owner_id = ${ownerId} or configuration_id in (${configsOwned})`
  );
  await del('configuration_revision_skills', sql`revision_id in (${configRevisionsOwned})`);
  await del('configuration_revisions', sql`configuration_id in (${configsOwned})`);
  await del('configurations', sql`owner_id = ${ownerId}`);
  await del('idempotency_records', sql`owner_id = ${ownerId}`);
  await del(
    'attempt_instructions',
    sql`version_id in (select id from factory.instruction_versions where owner_id = ${ownerId})`
  );
  await del(
    'journal',
    sql`owner_id = ${ownerId}
      or (owner_id is null and actor_kind = 'user' and actor = ${ownerId})`
  );
  await del('access_grants', sql`user_id = ${ownerId}`);
  return total;
}

async function deleteKFactoryBlobRow(
  db: KFactoryDatabase,
  ownerId: string,
  row: KFactoryBlobRow
): Promise<number> {
  const deleted =
    row.kind === 'content'
      ? await db
          .delete(contentVersions)
          .where(and(eq(contentVersions.id, row.id), eq(contentVersions.ownerId, ownerId)))
          .returning({ id: contentVersions.id })
      : await db
          .delete(instructionVersions)
          .where(and(eq(instructionVersions.id, row.id), eq(instructionVersions.ownerId, ownerId)))
          .returning({ id: instructionVersions.id });
  return deleted.length;
}

export async function eraseKFactoryUserData(params: {
  db: KFactoryDatabase;
  userId: string;
  getBlobStore: () => Promise<KFactoryBlobStore>;
  shouldStop?: () => boolean;
}): Promise<KFactoryErasureResult> {
  let data: KFactoryUserData;
  try {
    data = await findKFactoryUserData(params.db, params.userId);
  } catch (error) {
    throw new KFactoryErasureDatabaseError(error);
  }
  if (!data.hasData) return { kind: 'not_applicable' };
  if (params.shouldStop?.()) return { kind: 'continue', processedCount: 0 };

  let store: KFactoryBlobStore | undefined;
  if (data.blobRows.length > 0) {
    store = await params.getBlobStore();
    if (params.shouldStop?.()) return { kind: 'continue', processedCount: 0 };
  }

  let processedCount: number;
  try {
    processedCount = await params.db.transaction(tx =>
      deleteKFactoryUserDependents(tx, params.userId)
    );
  } catch (error) {
    throw new KFactoryErasureDatabaseError(error);
  }
  if (params.shouldStop?.()) return { kind: 'continue', processedCount };

  if (store) {
    for (const row of data.blobRows) {
      if (params.shouldStop?.()) return { kind: 'continue', processedCount };
      try {
        await store.delete(row.objectKey);
      } catch (error) {
        throw new KFactoryBlobDeleteError(error);
      }
      try {
        processedCount += await deleteKFactoryBlobRow(params.db, params.userId, row);
      } catch (error) {
        throw new KFactoryErasureDatabaseError(error);
      }
    }
  }
  if (params.shouldStop?.()) return { kind: 'continue', processedCount };

  let remaining: KFactoryUserData;
  try {
    remaining = await findKFactoryUserData(params.db, params.userId);
  } catch (error) {
    throw new KFactoryErasureDatabaseError(error);
  }
  if (remaining.hasData) return { kind: 'continue', processedCount };

  return { kind: 'erased', processedCount };
}
