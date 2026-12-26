import { sql, type SQL } from 'drizzle-orm';
import { getPostgresErrorCode } from '@/lib/db-errors';
import {
  MAX_LOCK_TIMEOUT_MS,
  batchTimeoutStatement,
  resolveBatchTimeouts,
} from '@/lib/retention-batch';
import {
  USER_DELETION_FACTORY_BATCH_SIZE,
  USER_DELETION_FACTORY_PAGE_TIMEOUT_MS,
  USER_DELETION_STOP_STARTING_RESERVE_MS,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase, KFactoryTransaction } from './database';

export type KFactoryOwnerErasureErrorCode =
  | 'blob_delete_failed'
  | 'blob_delete_timeout'
  | 'database_delete_failed'
  | 'database_delete_timeout';

export class KFactoryOwnerErasureError extends Error {
  readonly deletedBlobs: number;
  readonly deletedRows: number;

  constructor(
    readonly code: KFactoryOwnerErasureErrorCode,
    options?: ErrorOptions & { deletedBlobs?: number; deletedRows?: number }
  ) {
    super('KFactory owner erasure failed', options);
    this.name = 'KFactoryOwnerErasureError';
    this.deletedBlobs = options?.deletedBlobs ?? 0;
    this.deletedRows = options?.deletedRows ?? 0;
  }
}

export type KFactoryOwnerErasureResult = {
  deletedBlobs: number;
  deletedRows: number;
  completed: boolean;
};

export type KFactoryOwnerErasureOptions = {
  signal?: AbortSignal;
  remainingMs?: () => number;
};

type ErasureState = {
  deletedBlobs: number;
  deletedRows: number;
};

type BlobRow = {
  table: 'instruction_versions' | 'content_versions';
  id: string;
  objectKey: string;
};

const MISSING_BLOB_CODES: ReadonlySet<string> = new Set([
  'NoSuchKey',
  'NotFound',
  'NotFoundException',
  'NotFoundError',
  'BlobNotFound',
  'BlobNotFoundError',
]);

// `kfactoryBlobStore().delete` carries a 10s timeout. Do not start another object
// deletion unless enough of the handler window remains to finish it and persist.
const BLOB_DELETE_START_RESERVE_MS = Math.max(
  USER_DELETION_STOP_STARTING_RESERVE_MS,
  10_000 + 2_000
);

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

function tableSql(table: string): SQL {
  return sql.raw(`factory.${table}`);
}

function uuidList(ids: readonly string[]): SQL {
  return sql.join(
    ids.map(id => sql`${id}::uuid`),
    sql`, `
  );
}

function shouldStop(options: KFactoryOwnerErasureOptions): boolean {
  if (options.signal?.aborted) return true;
  const remaining = options.remainingMs?.();
  return remaining !== undefined && remaining <= USER_DELETION_STOP_STARTING_RESERVE_MS;
}

function shouldStopBeforeBlob(options: KFactoryOwnerErasureOptions): boolean {
  if (options.signal?.aborted) return true;
  const remaining = options.remainingMs?.();
  return remaining !== undefined && remaining <= BLOB_DELETE_START_RESERVE_MS;
}

async function runBatch<T>(
  db: KFactoryDatabase,
  options: KFactoryOwnerErasureOptions,
  operation: (tx: KFactoryTransaction) => Promise<T>
): Promise<T> {
  const remaining = options.remainingMs?.() ?? USER_DELETION_FACTORY_PAGE_TIMEOUT_MS;
  const timeouts = resolveBatchTimeouts(remaining, {
    maxStatementTimeoutMs: USER_DELETION_FACTORY_PAGE_TIMEOUT_MS,
    maxLockTimeoutMs: Math.min(MAX_LOCK_TIMEOUT_MS, USER_DELETION_FACTORY_PAGE_TIMEOUT_MS),
  });
  return await db.transaction(async tx => {
    await tx.execute(batchTimeoutStatement(timeouts));
    return await operation(tx);
  });
}

async function deleteMatching(
  tx: KFactoryTransaction,
  table: string,
  condition: SQL
): Promise<number> {
  const result = await tx.execute<{ count: number }>(sql`
    WITH deleted AS (DELETE FROM ${tableSql(table)} WHERE ${condition} RETURNING 1)
    SELECT count(*)::int AS count FROM deleted
  `);
  return Number(result.rows[0]?.count ?? 0);
}

async function deleteLimited(
  tx: KFactoryTransaction,
  table: string,
  condition: SQL
): Promise<number> {
  const target = tableSql(table);
  const result = await tx.execute<{ count: number }>(sql`
    WITH deleted AS (
      DELETE FROM ${target}
      WHERE ctid IN (
        SELECT ctid FROM ${target}
        WHERE ${condition}
        LIMIT ${sql.raw(String(USER_DELETION_FACTORY_BATCH_SIZE))}
      )
      RETURNING 1
    )
    SELECT count(*)::int AS count FROM deleted
  `);
  return Number(result.rows[0]?.count ?? 0);
}

async function drainRows(params: {
  db: KFactoryDatabase;
  options: KFactoryOwnerErasureOptions;
  state: ErasureState;
  table: string;
  condition: SQL;
}): Promise<boolean> {
  for (;;) {
    if (shouldStop(params.options)) return false;
    const deleted = await runBatch(params.db, params.options, tx =>
      deleteLimited(tx, params.table, params.condition)
    );
    if (deleted === 0) return true;
    params.state.deletedRows += deleted;
  }
}

async function drainRootEntities(params: {
  db: KFactoryDatabase;
  options: KFactoryOwnerErasureOptions;
  state: ErasureState;
  rootTable: string;
  rootCondition: SQL;
  deleteGroup: (tx: KFactoryTransaction, ids: readonly string[]) => Promise<number>;
}): Promise<boolean> {
  for (;;) {
    if (shouldStop(params.options)) return false;
    const batch = await runBatch(params.db, params.options, async tx => {
      const selected = await tx.execute<{ id: string }>(sql`
        SELECT id FROM ${tableSql(params.rootTable)}
        WHERE ${params.rootCondition}
        ORDER BY id
        LIMIT ${sql.raw(String(USER_DELETION_FACTORY_BATCH_SIZE))}
      `);
      const ids = selected.rows.map(row => row.id);
      if (ids.length === 0) return { selected: 0, deleted: 0 };
      return { selected: ids.length, deleted: await params.deleteGroup(tx, ids) };
    });
    params.state.deletedRows += batch.deleted;
    if (batch.selected === 0) return true;
    if (batch.selected < USER_DELETION_FACTORY_BATCH_SIZE) return true;
  }
}

async function selectBlobBatch(db: KFactoryDatabase, ownerId: string): Promise<BlobRow[]> {
  const instructionRows = await db.execute<{
    id: string;
    object_key: string;
  }>(sql`
    SELECT id, object_key
    FROM factory.instruction_versions
    WHERE owner_id = ${ownerId}
    ORDER BY id
    LIMIT ${sql.raw(String(USER_DELETION_FACTORY_BATCH_SIZE))}
  `);
  const rows: BlobRow[] = instructionRows.rows.map(row => ({
    table: 'instruction_versions' as const,
    id: row.id,
    objectKey: row.object_key,
  }));
  if (rows.length >= USER_DELETION_FACTORY_BATCH_SIZE) return rows;

  const contentRows = await db.execute<{
    id: string;
    object_key: string;
  }>(sql`
    SELECT id, object_key
    FROM factory.content_versions
    WHERE owner_id = ${ownerId}
    ORDER BY id
    LIMIT ${sql.raw(String(USER_DELETION_FACTORY_BATCH_SIZE - rows.length))}
  `);
  rows.push(
    ...contentRows.rows.map(row => ({
      table: 'content_versions' as const,
      id: row.id,
      objectKey: row.object_key,
    }))
  );
  return rows;
}

async function deleteBlobBatchRows(
  tx: KFactoryTransaction,
  ownerId: string,
  handled: readonly BlobRow[]
): Promise<number> {
  const instructionIds = handled
    .filter(row => row.table === 'instruction_versions')
    .map(row => row.id);
  const contentIds = handled.filter(row => row.table === 'content_versions').map(row => row.id);

  let deleted = 0;
  if (instructionIds.length > 0) {
    deleted += await deleteMatching(
      tx,
      'attempt_instructions',
      sql`version_id IN (${uuidList(instructionIds)})`
    );
    deleted += await deleteMatching(
      tx,
      'instruction_versions',
      sql`id IN (${uuidList(instructionIds)}) AND owner_id = ${ownerId}`
    );
  }
  if (contentIds.length > 0) {
    deleted += await deleteMatching(
      tx,
      'content_versions',
      sql`id IN (${uuidList(contentIds)}) AND owner_id = ${ownerId}`
    );
  }
  return deleted;
}

async function flushBlobBatchRows(
  params: {
    db: KFactoryDatabase;
    options: KFactoryOwnerErasureOptions;
    ownerId: string;
    state: ErasureState;
  },
  handled: readonly BlobRow[]
): Promise<void> {
  if (handled.length === 0) return;
  const deleted = await runBatch(params.db, params.options, tx =>
    deleteBlobBatchRows(tx, params.ownerId, handled)
  );
  params.state.deletedRows += deleted;
}

async function drainBlobVersions(params: {
  db: KFactoryDatabase;
  store: KFactoryBlobStore;
  ownerId: string;
  options: KFactoryOwnerErasureOptions;
  state: ErasureState;
}): Promise<boolean> {
  for (;;) {
    if (shouldStopBeforeBlob(params.options)) return false;
    const rows = await selectBlobBatch(params.db, params.ownerId);
    if (rows.length === 0) return true;

    const handled: BlobRow[] = [];
    for (const row of rows) {
      if (shouldStopBeforeBlob(params.options)) break;
      try {
        await params.store.delete(row.objectKey);
        params.state.deletedBlobs++;
        handled.push(row);
      } catch (error) {
        if (isMissingBlobError(error)) {
          params.state.deletedBlobs++;
          handled.push(row);
          continue;
        }
        try {
          await flushBlobBatchRows(params, handled);
        } catch {
          // Keep the blob deletion failure primary; unflushed rows stay for retry.
        }
        throw new KFactoryOwnerErasureError(
          isAbortError(error) ? 'blob_delete_timeout' : 'blob_delete_failed',
          {
            cause: error,
            deletedBlobs: params.state.deletedBlobs,
            deletedRows: params.state.deletedRows,
          }
        );
      }
    }

    await flushBlobBatchRows(params, handled);

    if (handled.length < rows.length) return false;
    if (rows.length < USER_DELETION_FACTORY_BATCH_SIZE) return true;
  }
}

export async function eraseKFactoryOwner(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  options: KFactoryOwnerErasureOptions = {}
): Promise<KFactoryOwnerErasureResult> {
  const state: ErasureState = { deletedBlobs: 0, deletedRows: 0 };
  const result = (completed: boolean): KFactoryOwnerErasureResult => ({
    ...state,
    completed,
  });

  try {
    const rowPhase = (table: string, condition: SQL) =>
      drainRows({ db, options, state, table, condition });

    if (
      !(await rowPhase(
        'configuration_revision_skills',
        sql`
          revision_id IN (
            SELECT revision.id
            FROM factory.configuration_revisions revision
            JOIN factory.configurations configuration ON configuration.id = revision.configuration_id
            WHERE configuration.owner_id = ${ownerId}
          )
        `
      ))
    ) {
      return result(false);
    }
    if (
      !(await rowPhase(
        'configuration_profile_managed_items',
        sql`
          configuration_id IN (
            SELECT configuration_id
            FROM factory.configuration_profile_bindings
            WHERE owner_id = ${ownerId}
          )
        `
      ))
    ) {
      return result(false);
    }
    if (!(await rowPhase('configuration_profile_publications', sql`owner_id = ${ownerId}`))) {
      return result(false);
    }
    for (const table of [
      'artifact_acknowledgments',
      'artifact_acceptances',
      'artifact_consumptions',
      'context_links',
      'manual_assertions',
    ]) {
      if (!(await rowPhase(table, sql`owner_id = ${ownerId}`))) return result(false);
    }
    if (
      !(await rowPhase(
        'handoff_revision_outputs',
        sql`task_id IN (SELECT id FROM factory.tasks WHERE owner_id = ${ownerId})`
      ))
    ) {
      return result(false);
    }
    if (
      !(await rowPhase(
        'messages',
        sql`
          owner_id = ${ownerId}
          AND NOT EXISTS (
            SELECT 1
            FROM factory.messages child
            WHERE child.task_id = factory.messages.task_id
              AND child.id <> factory.messages.id
              AND (
                child.thread_id = factory.messages.id
                OR child.reply_to_message_id = factory.messages.id
              )
          )
        `
      ))
    ) {
      return result(false);
    }
    if (
      !(await rowPhase(
        'handoff_revisions',
        sql`
          handoff_id IN (SELECT id FROM factory.handoffs WHERE owner_id = ${ownerId})
          AND id NOT IN (
            SELECT current_revision_id FROM factory.handoffs WHERE owner_id = ${ownerId}
          )
        `
      ))
    ) {
      return result(false);
    }
    if (
      !(await drainRootEntities({
        db,
        options,
        state,
        rootTable: 'handoffs',
        rootCondition: sql`owner_id = ${ownerId}`,
        deleteGroup: async (tx, ids) => {
          let deleted = 0;
          deleted += await deleteMatching(
            tx,
            'handoff_revisions',
            sql`handoff_id IN (${uuidList(ids)})`
          );
          deleted += await deleteMatching(
            tx,
            'handoffs',
            sql`id IN (${uuidList(ids)}) AND owner_id = ${ownerId}`
          );
          return deleted;
        },
      }))
    ) {
      return result(false);
    }
    if (
      !(await rowPhase(
        'artifact_publications',
        sql`
          owner_id = ${ownerId}
          AND NOT EXISTS (
            SELECT 1
            FROM factory.artifact_publications child
            WHERE child.supersedes_publication_id = factory.artifact_publications.id
          )
        `
      ))
    ) {
      return result(false);
    }
    if (
      !(await rowPhase(
        'document_revisions',
        sql`
          document_id IN (SELECT id FROM factory.documents WHERE owner_id = ${ownerId})
          AND id NOT IN (
            SELECT current_revision_id FROM factory.documents WHERE owner_id = ${ownerId}
          )
        `
      ))
    ) {
      return result(false);
    }
    if (
      !(await drainRootEntities({
        db,
        options,
        state,
        rootTable: 'documents',
        rootCondition: sql`owner_id = ${ownerId}`,
        deleteGroup: async (tx, ids) => {
          let deleted = 0;
          deleted += await deleteMatching(
            tx,
            'document_revisions',
            sql`document_id IN (${uuidList(ids)})`
          );
          deleted += await deleteMatching(
            tx,
            'documents',
            sql`id IN (${uuidList(ids)}) AND owner_id = ${ownerId}`
          );
          return deleted;
        },
      }))
    ) {
      return result(false);
    }
    for (const table of [
      'task_revision_unit_conditions',
      'task_revision_unit_checklist',
      'task_revision_units',
      'task_revision_milestones',
    ]) {
      if (
        !(await rowPhase(
          table,
          sql`
            revision_id IN (
              SELECT revision.id
              FROM factory.task_revisions revision
              JOIN factory.tasks task ON task.id = revision.task_id
              WHERE task.owner_id = ${ownerId}
            )
          `
        ))
      ) {
        return result(false);
      }
    }
    if (
      !(await rowPhase(
        'task_revisions',
        sql`
          task_id IN (SELECT id FROM factory.tasks WHERE owner_id = ${ownerId})
          AND id NOT IN (
            SELECT current_revision_id FROM factory.tasks WHERE owner_id = ${ownerId}
          )
        `
      ))
    ) {
      return result(false);
    }
    if (
      !(await drainRootEntities({
        db,
        options,
        state,
        rootTable: 'tasks',
        rootCondition: sql`owner_id = ${ownerId}`,
        deleteGroup: async (tx, ids) => {
          let deleted = 0;
          deleted += await deleteMatching(tx, 'task_revisions', sql`task_id IN (${uuidList(ids)})`);
          deleted += await deleteMatching(
            tx,
            'tasks',
            sql`id IN (${uuidList(ids)}) AND owner_id = ${ownerId}`
          );
          return deleted;
        },
      }))
    ) {
      return result(false);
    }
    if (!(await rowPhase('configuration_profile_bindings', sql`owner_id = ${ownerId}`))) {
      return result(false);
    }
    if (
      !(await rowPhase(
        'configuration_revisions',
        sql`
          configuration_id IN (
            SELECT id FROM factory.configurations WHERE owner_id = ${ownerId}
          )
          AND id NOT IN (
            SELECT current_revision_id FROM factory.configurations WHERE owner_id = ${ownerId}
          )
        `
      ))
    ) {
      return result(false);
    }
    if (
      !(await drainRootEntities({
        db,
        options,
        state,
        rootTable: 'configurations',
        rootCondition: sql`owner_id = ${ownerId}`,
        deleteGroup: async (tx, ids) => {
          let deleted = 0;
          deleted += await deleteMatching(
            tx,
            'configuration_revisions',
            sql`configuration_id IN (${uuidList(ids)})`
          );
          deleted += await deleteMatching(
            tx,
            'configurations',
            sql`id IN (${uuidList(ids)}) AND owner_id = ${ownerId}`
          );
          return deleted;
        },
      }))
    ) {
      return result(false);
    }
    if (
      !(await drainBlobVersions({
        db,
        store,
        ownerId,
        options,
        state,
      }))
    ) {
      return result(false);
    }
    if (!(await rowPhase('idempotency_records', sql`owner_id = ${ownerId}`))) {
      return result(false);
    }
    if (
      !(await rowPhase(
        'journal',
        sql`
          owner_id = ${ownerId}
          OR (actor_kind = 'user' AND actor = ${ownerId})
        `
      ))
    ) {
      return result(false);
    }
    if (!(await rowPhase('access_grants', sql`user_id = ${ownerId}`))) {
      return result(false);
    }
    return result(true);
  } catch (error) {
    if (error instanceof KFactoryOwnerErasureError) throw error;
    const code = getPostgresErrorCode(error);
    throw new KFactoryOwnerErasureError(
      code === '57014' || code === '55P03' ? 'database_delete_timeout' : 'database_delete_failed',
      { cause: error, deletedBlobs: state.deletedBlobs, deletedRows: state.deletedRows }
    );
  }
}
