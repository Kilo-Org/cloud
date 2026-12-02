import { describe, expect, it, vi } from 'vitest';
import { databaseTypeParsers } from '@kilocode/db/client';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { createReplicaDatabase, createStateDb } from './databases';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<{ databaseTypeParsers: typeof databaseTypeParsers }>();
  return { ...actual, getWorkerDb: () => ({ execute }) };
});

it('uses the signed subject and exact generation in the personal-only dispatch lookup', async () => {
  const state = createStateDb({ connectionString: 'postgres://state.invalid/export_fixture' });
  execute
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ id: 'export-id' }] });

  await expect(state.exportGenerationBelongsToUser('export-id', 7, 'owner-id', true)).resolves.toBe(
    false
  );
  await expect(state.exportGenerationBelongsToUser('export-id', 8, 'owner-id', true)).resolves.toBe(
    true
  );
  const dialect = new PgDialect();
  for (const [index, generation] of [7, 8].entries()) {
    const query = dialect.sqlToQuery(execute.mock.calls[index]?.[0] as SQL);
    expect(query.sql).toContain("subject_type = 'user' AND kilo_user_id = $2");
    expect(query.sql).toContain('dispatch_generation = $3');
    expect(query.sql).not.toContain('organization');
    expect(query.params).toEqual(['export-id', 'owner-id', generation]);
  }
});

describe('replica database lifecycle', () => {
  it('reuses one max-one pool and closes it once after all queries', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ id: 'first' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'second' }] });
    const end = vi.fn().mockResolvedValue(undefined);
    const createPool = vi.fn(() => ({ query, end }));
    const warehouse = createReplicaDatabase(
      { connectionString: 'postgres://hyperdrive.example/database' },
      'warehouse',
      createPool
    );

    await expect(warehouse.query('SELECT $1', ['first'])).resolves.toEqual([{ id: 'first' }]);
    await expect(warehouse.query('SELECT $1', ['second'])).resolves.toEqual([{ id: 'second' }]);
    await warehouse.close();

    expect(createPool).toHaveBeenCalledOnce();
    expect(createPool).toHaveBeenCalledWith({
      connectionString: 'postgres://hyperdrive.example/database',
      max: 1,
      statement_timeout: 30_000,
      types: databaseTypeParsers,
    });
    expect(query).toHaveBeenNthCalledWith(1, 'SELECT $1', ['first']);
    expect(query).toHaveBeenNthCalledWith(2, 'SELECT $1', ['second']);
    expect(query).toHaveBeenCalledTimes(2);
    expect(end).toHaveBeenCalledOnce();
  });

  it('leaves cleanup with the owner when a query rejects', async () => {
    const failure = new Error('warehouse unavailable');
    const query = vi.fn().mockRejectedValue(failure);
    const end = vi.fn().mockResolvedValue(undefined);
    const warehouse = createReplicaDatabase(
      { connectionString: 'postgres://hyperdrive.example/database' },
      'warehouse',
      () => ({ query, end })
    );

    await expect(warehouse.query('SELECT 1', [])).rejects.toBe(failure);
    expect(end).not.toHaveBeenCalled();

    await warehouse.close();
    expect(end).toHaveBeenCalledOnce();
  });
});
