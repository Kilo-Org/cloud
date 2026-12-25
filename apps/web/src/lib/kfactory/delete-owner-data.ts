import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase } from './database';
import { contentVersions, instructionVersions } from './schema';

const DEFAULT_BATCH_SIZE = 250;

export const KFACTORY_OWNER_DELETION_TABLES = [
  'factory.artifact_acknowledgments',
  'factory.artifact_consumptions',
  'factory.artifact_acceptances',
  'factory.handoff_revision_outputs',
  'factory.handoff_revisions',
  'factory.handoffs',
  'factory.context_links',
  'factory.artifact_publications',
  'factory.messages',
  'factory.task_revision_unit_conditions',
  'factory.task_revision_unit_checklist',
  'factory.task_revision_units',
  'factory.task_revision_milestones',
  'factory.document_revisions',
  'factory.task_revisions',
  'factory.documents',
  'factory.tasks',
  'factory.configuration_profile_managed_items',
  'factory.configuration_profile_publications',
  'factory.configuration_profile_bindings',
  'factory.configuration_revision_skills',
  'factory.configuration_revisions',
  'factory.configurations',
  'factory.attempt_instructions',
  'factory.content_versions',
  'factory.instruction_versions',
  'factory.idempotency_records',
  'factory.journal',
  'factory.access_grants',
] as const;

export type DeleteKFactoryOwnerDataParams = {
  db: KFactoryDatabase;
  store: KFactoryBlobStore;
  ownerId: string;
  batchSize?: number;
  shouldStop?: () => boolean;
  onDeleted?: (deleted: number) => void;
};

export type DeleteKFactoryOwnerDataResult = {
  done: boolean;
  deleted: number;
};

type KFactoryOwnerDeletionTable = (typeof KFACTORY_OWNER_DELETION_TABLES)[number];

type DeleteBatch = (limit: number) => Promise<number>;

type DeletionStep = {
  tables: readonly KFactoryOwnerDeletionTable[];
  deleteBatch: DeleteBatch;
};

type PairedTableOptions = {
  parent: string;
  child: string;
  childParentColumn: string;
};

function rowCount(result: unknown): number {
  return (result as { rowCount?: number | null }).rowCount ?? 0;
}

function ownerTableDeleteBatch(
  db: KFactoryDatabase,
  table: string,
  ownerId: string,
  options: { column?: string; orderBy?: string } = {}
): DeleteBatch {
  const column = options.column ?? 'owner_id';
  const orderBy = options.orderBy ? sql.raw(` ORDER BY ${options.orderBy}`) : sql``;
  return async limit => {
    const result = await db.execute(sql`
      DELETE FROM ${sql.raw(table)}
      WHERE ctid IN (
        SELECT ctid FROM ${sql.raw(table)}
        WHERE ${sql.raw(column)} = ${ownerId}${orderBy}
        LIMIT ${limit}
      )
    `);
    return rowCount(result);
  };
}

function joinedTableDeleteBatch(db: KFactoryDatabase, table: string, scopeSql: SQL): DeleteBatch {
  return async limit => {
    const result = await db.execute(sql`
      DELETE FROM ${sql.raw(table)} AS target
      WHERE target.ctid IN (
        SELECT target.ctid FROM ${sql.raw(table)} AS target
        WHERE ${scopeSql}
        LIMIT ${limit}
      )
    `);
    return rowCount(result);
  };
}

function pairedTableDeleteBatch(
  db: KFactoryDatabase,
  options: PairedTableOptions,
  ownerId: string
): DeleteBatch {
  return async limit => {
    return db.transaction(async tx => {
      const selected = await tx.execute(sql`
        SELECT id FROM ${sql.raw(options.parent)}
        WHERE owner_id = ${ownerId}
        ORDER BY id
        LIMIT ${limit}
      `);
      const ids = ((selected as unknown as { rows?: { id?: unknown }[] }).rows ?? []).flatMap(row =>
        typeof row.id === 'string' ? [row.id] : []
      );
      if (ids.length === 0) return 0;
      const idParams = sql.join(
        ids.map(id => sql`${id}::uuid`),
        sql`, `
      );
      const childResult = await tx.execute(sql`
        DELETE FROM ${sql.raw(options.child)}
        WHERE ${sql.raw(options.childParentColumn)} IN (${idParams})
      `);
      const parentResult = await tx.execute(sql`
        DELETE FROM ${sql.raw(options.parent)}
        WHERE owner_id = ${ownerId} AND id IN (${idParams})
      `);
      return rowCount(childResult) + rowCount(parentResult);
    });
  };
}

function blobTableDeleteBatch(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  table: 'content' | 'instruction',
  ownerId: string
): DeleteBatch {
  return async limit => {
    const rows =
      table === 'content'
        ? await db
            .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
            .from(contentVersions)
            .where(eq(contentVersions.ownerId, ownerId))
            .orderBy(contentVersions.id)
            .limit(Math.min(limit, 1))
        : await db
            .select({ id: instructionVersions.id, objectKey: instructionVersions.objectKey })
            .from(instructionVersions)
            .where(eq(instructionVersions.ownerId, ownerId))
            .orderBy(instructionVersions.id)
            .limit(Math.min(limit, 1));
    const row = rows[0];
    if (!row) return 0;
    // Delete one blob before its index row so each completed row is durable,
    // shouldStop is honored between rows, and retries never orphan an object.
    await store.delete(row.objectKey);
    const result =
      table === 'content'
        ? await db
            .delete(contentVersions)
            .where(and(eq(contentVersions.ownerId, ownerId), eq(contentVersions.id, row.id)))
        : await db
            .delete(instructionVersions)
            .where(
              and(eq(instructionVersions.ownerId, ownerId), eq(instructionVersions.id, row.id))
            );
    return rowCount(result);
  };
}

function buildDeletionSteps(params: DeleteKFactoryOwnerDataParams): readonly DeletionStep[] {
  const { db, store, ownerId } = params;
  const steps = [
    {
      tables: ['factory.artifact_acknowledgments'],
      deleteBatch: ownerTableDeleteBatch(db, 'factory.artifact_acknowledgments', ownerId),
    },
    {
      tables: ['factory.artifact_consumptions'],
      deleteBatch: ownerTableDeleteBatch(db, 'factory.artifact_consumptions', ownerId),
    },
    {
      tables: ['factory.artifact_acceptances'],
      deleteBatch: ownerTableDeleteBatch(db, 'factory.artifact_acceptances', ownerId),
    },
    {
      tables: ['factory.context_links'],
      deleteBatch: ownerTableDeleteBatch(db, 'factory.context_links', ownerId),
    },
    {
      tables: ['factory.handoff_revision_outputs'],
      deleteBatch: joinedTableDeleteBatch(
        db,
        'factory.handoff_revision_outputs',
        sql`
          EXISTS (
            SELECT 1
            FROM factory.handoff_revisions AS revision
            JOIN factory.handoffs AS handoff
              ON handoff.id = revision.handoff_id AND handoff.task_id = revision.task_id
            WHERE revision.id = target.revision_id
              AND revision.task_id = target.task_id
              AND handoff.owner_id = ${ownerId}
          )
        `
      ),
    },
    {
      // handoffs.current_revision_id and handoff_revisions.handoff_id form a deferred
      // foreign-key cycle, so both tables must be removed in the same transaction.
      tables: ['factory.handoff_revisions', 'factory.handoffs'],
      deleteBatch: pairedTableDeleteBatch(
        db,
        {
          parent: 'factory.handoffs',
          child: 'factory.handoff_revisions',
          childParentColumn: 'handoff_id',
        },
        ownerId
      ),
    },
    {
      tables: ['factory.artifact_publications'],
      deleteBatch: ownerTableDeleteBatch(db, 'factory.artifact_publications', ownerId, {
        orderBy: 'version DESC, created_at DESC, id DESC',
      }),
    },
    {
      tables: ['factory.messages'],
      deleteBatch: ownerTableDeleteBatch(db, 'factory.messages', ownerId, {
        orderBy: 'sequence DESC',
      }),
    },
    {
      tables: ['factory.task_revision_unit_conditions'],
      deleteBatch: joinedTableDeleteBatch(
        db,
        'factory.task_revision_unit_conditions',
        sql`
          EXISTS (
            SELECT 1
            FROM factory.task_revisions AS revision
            JOIN factory.tasks AS task ON task.id = revision.task_id
            WHERE revision.id = target.revision_id AND task.owner_id = ${ownerId}
          )
        `
      ),
    },
    {
      tables: ['factory.task_revision_unit_checklist'],
      deleteBatch: joinedTableDeleteBatch(
        db,
        'factory.task_revision_unit_checklist',
        sql`
          EXISTS (
            SELECT 1
            FROM factory.task_revisions AS revision
            JOIN factory.tasks AS task ON task.id = revision.task_id
            WHERE revision.id = target.revision_id AND task.owner_id = ${ownerId}
          )
        `
      ),
    },
    {
      tables: ['factory.task_revision_units'],
      deleteBatch: joinedTableDeleteBatch(
        db,
        'factory.task_revision_units',
        sql`
          EXISTS (
            SELECT 1
            FROM factory.task_revisions AS revision
            JOIN factory.tasks AS task ON task.id = revision.task_id
            WHERE revision.id = target.revision_id AND task.owner_id = ${ownerId}
          )
        `
      ),
    },
    {
      tables: ['factory.task_revision_milestones'],
      deleteBatch: joinedTableDeleteBatch(
        db,
        'factory.task_revision_milestones',
        sql`
          EXISTS (
            SELECT 1
            FROM factory.task_revisions AS revision
            JOIN factory.tasks AS task ON task.id = revision.task_id
            WHERE revision.id = target.revision_id AND task.owner_id = ${ownerId}
          )
        `
      ),
    },
    {
      // documents.current_revision_id and document_revisions.document_id form a
      // deferred foreign-key cycle, so both tables must be removed together.
      tables: ['factory.document_revisions', 'factory.documents'],
      deleteBatch: pairedTableDeleteBatch(
        db,
        {
          parent: 'factory.documents',
          child: 'factory.document_revisions',
          childParentColumn: 'document_id',
        },
        ownerId
      ),
    },
    {
      // tasks.current_revision_id and task_revisions.task_id form a deferred
      // foreign-key cycle, so both tables must be removed together.
      tables: ['factory.task_revisions', 'factory.tasks'],
      deleteBatch: pairedTableDeleteBatch(
        db,
        {
          parent: 'factory.tasks',
          child: 'factory.task_revisions',
          childParentColumn: 'task_id',
        },
        ownerId
      ),
    },
    {
      tables: ['factory.configuration_profile_managed_items'],
      deleteBatch: joinedTableDeleteBatch(
        db,
        'factory.configuration_profile_managed_items',
        sql`
          EXISTS (
            SELECT 1 FROM factory.configuration_profile_bindings AS binding
            WHERE binding.configuration_id = target.configuration_id
              AND binding.owner_id = ${ownerId}
          )
        `
      ),
    },
    {
      tables: ['factory.configuration_profile_publications'],
      deleteBatch: ownerTableDeleteBatch(db, 'factory.configuration_profile_publications', ownerId),
    },
    {
      tables: ['factory.configuration_profile_bindings'],
      deleteBatch: ownerTableDeleteBatch(db, 'factory.configuration_profile_bindings', ownerId),
    },
    {
      tables: ['factory.configuration_revision_skills'],
      deleteBatch: joinedTableDeleteBatch(
        db,
        'factory.configuration_revision_skills',
        sql`
          EXISTS (
            SELECT 1
            FROM factory.configuration_revisions AS revision
            JOIN factory.configurations AS configuration
              ON configuration.id = revision.configuration_id
            WHERE revision.id = target.revision_id AND configuration.owner_id = ${ownerId}
          )
        `
      ),
    },
    {
      // configurations.current_revision_id and configuration_revisions.configuration_id
      // form a deferred foreign-key cycle, so both tables must be removed together.
      tables: ['factory.configuration_revisions', 'factory.configurations'],
      deleteBatch: pairedTableDeleteBatch(
        db,
        {
          parent: 'factory.configurations',
          child: 'factory.configuration_revisions',
          childParentColumn: 'configuration_id',
        },
        ownerId
      ),
    },
    {
      tables: ['factory.attempt_instructions'],
      deleteBatch: joinedTableDeleteBatch(
        db,
        'factory.attempt_instructions',
        sql`
          EXISTS (
            SELECT 1 FROM factory.instruction_versions AS instruction
            WHERE instruction.id = target.version_id AND instruction.owner_id = ${ownerId}
          )
        `
      ),
    },
    {
      tables: ['factory.content_versions'],
      deleteBatch: blobTableDeleteBatch(db, store, 'content', ownerId),
    },
    {
      tables: ['factory.instruction_versions'],
      deleteBatch: blobTableDeleteBatch(db, store, 'instruction', ownerId),
    },
    {
      tables: ['factory.idempotency_records'],
      deleteBatch: ownerTableDeleteBatch(db, 'factory.idempotency_records', ownerId),
    },
    {
      tables: ['factory.journal'],
      deleteBatch: ownerTableDeleteBatch(db, 'factory.journal', ownerId),
    },
    {
      tables: ['factory.access_grants'],
      deleteBatch: ownerTableDeleteBatch(db, 'factory.access_grants', ownerId, {
        column: 'user_id',
      }),
    },
  ] as const satisfies readonly DeletionStep[];

  type CoveredTable = (typeof steps)[number]['tables'][number];
  type MissingTable = Exclude<KFactoryOwnerDeletionTable, CoveredTable>;
  const coverage: MissingTable extends never ? true : never = true;
  void coverage;

  return steps;
}

export async function deleteKFactoryOwnerData(
  params: DeleteKFactoryOwnerDataParams
): Promise<DeleteKFactoryOwnerDataResult> {
  const batchSize = Math.max(1, params.batchSize ?? DEFAULT_BATCH_SIZE);
  const shouldStop = params.shouldStop ?? (() => false);
  const onDeleted = params.onDeleted ?? (() => {});
  let deleted = 0;

  for (const step of buildDeletionSteps(params)) {
    for (;;) {
      if (shouldStop()) return { done: false, deleted };
      const batchDeleted = await step.deleteBatch(batchSize);
      if (batchDeleted === 0) break;
      deleted += batchDeleted;
      onDeleted(batchDeleted);
    }
  }
  return { done: true, deleted };
}
