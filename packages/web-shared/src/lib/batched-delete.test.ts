import { describe, expect, it, jest } from '@jest/globals';
import { lt, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { passkey_challenges } from '@kilocode/db/schema';
import {
  deleteRowsInBatches,
  type BatchedDeleteExecutor,
  type DeleteRowsInBatchesOptions,
} from './batched-delete';

function renderQuery(query: SQL): string {
  return new PgDialect().sqlToQuery(query).sql;
}

function fakeExecutor(rowCounts: Array<number | null>) {
  const queries: SQL[] = [];
  const execute = jest.fn(async (query: SQL) => {
    queries.push(query);
    return { rowCount: rowCounts[queries.length - 1] ?? 0 };
  });
  return {
    queries,
    executor: { execute } as unknown as BatchedDeleteExecutor,
  };
}

const where = lt(passkey_challenges.expires_at, '2026-01-01T00:00:00.000Z');
const orderBy = sql`${passkey_challenges.expires_at} ASC`;

function options(
  executor: BatchedDeleteExecutor,
  overrides: Partial<DeleteRowsInBatchesOptions> = {}
): DeleteRowsInBatchesOptions {
  return {
    executor,
    table: passkey_challenges,
    where,
    orderBy,
    batchSize: 10,
    maxBatches: 5,
    ...overrides,
  };
}

describe('deleteRowsInBatches', () => {
  it('deletes in bounded FOR UPDATE SKIP LOCKED batches without RETURNING', async () => {
    const { executor, queries } = fakeExecutor([2]);

    await expect(deleteRowsInBatches(options(executor))).resolves.toBe(2);

    expect(queries).toHaveLength(1);
    const rendered = renderQuery(queries[0]);
    expect(rendered).toContain('FOR UPDATE SKIP LOCKED');
    expect(rendered).toContain('ORDER BY');
    expect(rendered).toContain('"passkey_challenges"."expires_at" ASC');
    expect(rendered).not.toMatch(/RETURNING/i);
    expect(rendered).toContain('DELETE FROM');
  });

  it('omits ORDER BY when no order is supplied', async () => {
    const { executor, queries } = fakeExecutor([1]);

    await deleteRowsInBatches(options(executor, { orderBy: undefined }));

    const rendered = renderQuery(queries[0]);
    expect(rendered).not.toContain('ORDER BY');
    expect(rendered).toContain('FOR UPDATE SKIP LOCKED');
  });

  it('stops early once a batch deletes fewer than batchSize rows', async () => {
    const { executor, queries } = fakeExecutor([3, 1]);

    await expect(
      deleteRowsInBatches(options(executor, { batchSize: 3, maxBatches: 10 }))
    ).resolves.toBe(4);

    expect(queries).toHaveLength(2);
  });

  it('stops after maxBatches even when every batch is full', async () => {
    const { executor, queries } = fakeExecutor([3, 3, 3]);

    await expect(
      deleteRowsInBatches(options(executor, { batchSize: 3, maxBatches: 2 }))
    ).resolves.toBe(6);

    expect(queries).toHaveLength(2);
  });

  it('treats a missing rowCount as zero deletions', async () => {
    const { executor, queries } = fakeExecutor([null]);

    await expect(deleteRowsInBatches(options(executor))).resolves.toBe(0);
    expect(queries).toHaveLength(1);
  });

  it('rejects non-positive batch limits', async () => {
    const { executor } = fakeExecutor([]);

    await expect(deleteRowsInBatches(options(executor, { batchSize: 0 }))).rejects.toThrow(
      'batchSize must be a positive integer'
    );
    await expect(deleteRowsInBatches(options(executor, { maxBatches: 0 }))).rejects.toThrow(
      'maxBatches must be a positive integer'
    );
  });
});
