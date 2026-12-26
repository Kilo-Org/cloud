import { eq, sql, type SQL } from 'drizzle-orm';
import { getPostgresErrorCode } from '@/lib/db-errors';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import { contentVersions, instructionVersions } from './schema';

export type KFactoryOwnerErasureErrorCode =
  | 'blob_delete_failed'
  | 'blob_delete_timeout'
  | 'database_delete_failed'
  | 'database_delete_timeout';

export class KFactoryOwnerErasureError extends Error {
  constructor(
    readonly code: KFactoryOwnerErasureErrorCode,
    options?: ErrorOptions
  ) {
    super('KFactory owner erasure failed', options);
    this.name = 'KFactoryOwnerErasureError';
  }
}

export type KFactoryOwnerErasureResult = {
  deletedBlobs: number;
  deletedRows: number;
};

const MISSING_BLOB_CODES: ReadonlySet<string> = new Set([
  'NoSuchKey',
  'NotFound',
  'NotFoundException',
  'NotFoundError',
  'BlobNotFound',
  'BlobNotFoundError',
]);

function readErrorToken(error: unknown, key: string): string | undefined {
  if (!error || typeof error !== 'object' || !(key in error)) return undefined;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

function isMissingBlobError(error: unknown): boolean {
  for (const key of ['name', 'Code', 'code'] as const) {
    const token = readErrorToken(error, key);
    if (token && MISSING_BLOB_CODES.has(token)) return true;
  }
  return false;
}

function isAbortError(error: unknown): boolean {
  for (const key of ['name', 'code'] as const) {
    const token = readErrorToken(error, key);
    if (token && ['AbortError', 'TimeoutError', 'ABORT_ERR'].includes(token)) return true;
  }
  return false;
}

async function deleteOwnedRows(tx: KFactoryTransaction, statement: SQL): Promise<number> {
  const result = await tx.execute<{ count: number }>(sql`
    WITH deleted AS (${statement} RETURNING 1)
    SELECT count(*)::int AS count FROM deleted
  `);
  return Number(result.rows[0]?.count ?? 0);
}

export async function eraseKFactoryOwner(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  options: { signal?: AbortSignal } = {}
): Promise<KFactoryOwnerErasureResult> {
  try {
    return await db.transaction(async tx => {
      if (options.signal?.aborted) {
        throw new KFactoryOwnerErasureError('blob_delete_timeout');
      }

      const contentBlobRows = await tx
        .select({ objectKey: contentVersions.objectKey })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, ownerId));
      const instructionBlobRows = await tx
        .select({ objectKey: instructionVersions.objectKey })
        .from(instructionVersions)
        .where(eq(instructionVersions.ownerId, ownerId));
      const blobKeys = [
        ...new Set([
          ...instructionBlobRows.map(row => row.objectKey),
          ...contentBlobRows.map(row => row.objectKey),
        ]),
      ];

      let deletedBlobs = 0;
      for (const key of blobKeys) {
        if (options.signal?.aborted) {
          throw new KFactoryOwnerErasureError('blob_delete_timeout');
        }
        try {
          await store.delete(key);
          deletedBlobs++;
        } catch (error) {
          if (isMissingBlobError(error)) {
            deletedBlobs++;
            continue;
          }
          throw new KFactoryOwnerErasureError(
            isAbortError(error) ? 'blob_delete_timeout' : 'blob_delete_failed',
            { cause: error }
          );
        }
      }

      if (options.signal?.aborted) {
        throw new KFactoryOwnerErasureError('database_delete_timeout');
      }

      let deletedRows = 0;
      const runDelete = async (statement: SQL) => {
        deletedRows += await deleteOwnedRows(tx, statement);
      };

      await runDelete(sql`
        DELETE FROM factory.attempt_instructions
        WHERE version_id IN (
          SELECT id FROM factory.instruction_versions WHERE owner_id = ${ownerId}
        )
      `);
      await runDelete(sql`
        DELETE FROM factory.configuration_revision_skills
        WHERE revision_id IN (
          SELECT revision.id
          FROM factory.configuration_revisions revision
          JOIN factory.configurations configuration ON configuration.id = revision.configuration_id
          WHERE configuration.owner_id = ${ownerId}
        )
      `);
      await runDelete(sql`
        DELETE FROM factory.configuration_profile_managed_items
        WHERE configuration_id IN (
          SELECT configuration_id
          FROM factory.configuration_profile_bindings
          WHERE owner_id = ${ownerId}
        )
      `);
      await runDelete(sql`
        DELETE FROM factory.configuration_profile_publications WHERE owner_id = ${ownerId}
      `);
      await runDelete(
        sql`DELETE FROM factory.artifact_acknowledgments WHERE owner_id = ${ownerId}`
      );
      await runDelete(sql`DELETE FROM factory.artifact_acceptances WHERE owner_id = ${ownerId}`);
      await runDelete(sql`DELETE FROM factory.artifact_consumptions WHERE owner_id = ${ownerId}`);
      await runDelete(sql`DELETE FROM factory.context_links WHERE owner_id = ${ownerId}`);
      await runDelete(sql`DELETE FROM factory.manual_assertions WHERE owner_id = ${ownerId}`);
      await runDelete(sql`
        DELETE FROM factory.handoff_revision_outputs
        WHERE task_id IN (SELECT id FROM factory.tasks WHERE owner_id = ${ownerId})
      `);
      await runDelete(sql`DELETE FROM factory.messages WHERE owner_id = ${ownerId}`);
      await runDelete(sql`
        DELETE FROM factory.handoff_revisions
        WHERE task_id IN (SELECT id FROM factory.tasks WHERE owner_id = ${ownerId})
      `);
      await runDelete(sql`DELETE FROM factory.handoffs WHERE owner_id = ${ownerId}`);
      await runDelete(sql`DELETE FROM factory.artifact_publications WHERE owner_id = ${ownerId}`);
      await runDelete(sql`
        DELETE FROM factory.document_revisions
        WHERE task_id IN (SELECT id FROM factory.tasks WHERE owner_id = ${ownerId})
      `);
      await runDelete(sql`DELETE FROM factory.documents WHERE owner_id = ${ownerId}`);
      await runDelete(sql`
        DELETE FROM factory.task_revision_unit_conditions
        WHERE revision_id IN (
          SELECT revision.id
          FROM factory.task_revisions revision
          JOIN factory.tasks task ON task.id = revision.task_id
          WHERE task.owner_id = ${ownerId}
        )
      `);
      await runDelete(sql`
        DELETE FROM factory.task_revision_unit_checklist
        WHERE revision_id IN (
          SELECT revision.id
          FROM factory.task_revisions revision
          JOIN factory.tasks task ON task.id = revision.task_id
          WHERE task.owner_id = ${ownerId}
        )
      `);
      await runDelete(sql`
        DELETE FROM factory.task_revision_units
        WHERE revision_id IN (
          SELECT revision.id
          FROM factory.task_revisions revision
          JOIN factory.tasks task ON task.id = revision.task_id
          WHERE task.owner_id = ${ownerId}
        )
      `);
      await runDelete(sql`
        DELETE FROM factory.task_revision_milestones
        WHERE revision_id IN (
          SELECT revision.id
          FROM factory.task_revisions revision
          JOIN factory.tasks task ON task.id = revision.task_id
          WHERE task.owner_id = ${ownerId}
        )
      `);
      await runDelete(sql`
        DELETE FROM factory.task_revisions
        WHERE task_id IN (SELECT id FROM factory.tasks WHERE owner_id = ${ownerId})
      `);
      await runDelete(sql`DELETE FROM factory.tasks WHERE owner_id = ${ownerId}`);
      await runDelete(
        sql`DELETE FROM factory.configuration_profile_bindings WHERE owner_id = ${ownerId}`
      );
      await runDelete(sql`
        DELETE FROM factory.configuration_revisions
        WHERE configuration_id IN (
          SELECT id FROM factory.configurations WHERE owner_id = ${ownerId}
        )
      `);
      await runDelete(sql`DELETE FROM factory.configurations WHERE owner_id = ${ownerId}`);
      await runDelete(sql`DELETE FROM factory.content_versions WHERE owner_id = ${ownerId}`);
      await runDelete(sql`DELETE FROM factory.instruction_versions WHERE owner_id = ${ownerId}`);
      await runDelete(sql`DELETE FROM factory.idempotency_records WHERE owner_id = ${ownerId}`);
      await runDelete(sql`
        DELETE FROM factory.journal
        WHERE owner_id = ${ownerId}
          OR (actor_kind = 'user' AND actor = ${ownerId})
      `);
      await runDelete(sql`DELETE FROM factory.access_grants WHERE user_id = ${ownerId}`);

      return { deletedBlobs, deletedRows };
    });
  } catch (error) {
    if (error instanceof KFactoryOwnerErasureError) throw error;
    const code = getPostgresErrorCode(error);
    throw new KFactoryOwnerErasureError(
      code === '57014' ? 'database_delete_timeout' : 'database_delete_failed',
      { cause: error }
    );
  }
}
