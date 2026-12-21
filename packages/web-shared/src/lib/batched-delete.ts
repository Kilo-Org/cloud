import 'server-only';
import { sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { DrizzleConnection } from './drizzle';

export const DEFAULT_DELETE_BATCH_SIZE = 1_000;
export const DEFAULT_DELETE_MAX_BATCHES = 100;

export type BatchedDeleteExecutor = Pick<DrizzleConnection, 'execute'>;

export type DeleteRowsInBatchesOptions = {
  executor: BatchedDeleteExecutor;
  table: PgTable;
  where: SQL;
  orderBy?: SQL;
  batchSize?: number;
  maxBatches?: number;
};

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got ${value}`);
  }
}

/**
 * Delete every row matching `where` in bounded `FOR UPDATE SKIP LOCKED` batches.
 *
 * Each batch locks only the rows it is about to remove, so concurrent writers
 * are never blocked and a large cleanup cannot hold a table-wide lock. The
 * batch count is capped per call, and the sweep stops early once a batch
 * removes fewer rows than `batchSize`. Deletions are counted from `rowCount`
 * rather than `RETURNING`, avoiding a result array of deleted keys.
 */
export async function deleteRowsInBatches({
  executor,
  table,
  where,
  orderBy,
  batchSize = DEFAULT_DELETE_BATCH_SIZE,
  maxBatches = DEFAULT_DELETE_MAX_BATCHES,
}: DeleteRowsInBatchesOptions): Promise<number> {
  assertPositiveInteger('batchSize', batchSize);
  assertPositiveInteger('maxBatches', maxBatches);

  let totalDeleted = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const selected =
      orderBy === undefined
        ? sql`SELECT ctid FROM ${table} WHERE ${where} LIMIT ${batchSize} FOR UPDATE SKIP LOCKED`
        : sql`SELECT ctid FROM ${table} WHERE ${where} ORDER BY ${orderBy} LIMIT ${batchSize} FOR UPDATE SKIP LOCKED`;
    const result = await executor.execute(sql`
      WITH batch AS (${selected})
      DELETE FROM ${table} AS target
      USING batch
      WHERE target.ctid = batch.ctid
    `);
    const deleted = result.rowCount ?? 0;
    totalDeleted += deleted;
    if (deleted < batchSize) break;
  }
  return totalDeleted;
}
