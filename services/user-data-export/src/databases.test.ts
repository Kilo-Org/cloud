import { beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseTypeParsers } from '@kilocode/db/client';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { createReplicaDatabase, createStateDb } from './databases';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<{ databaseTypeParsers: typeof databaseTypeParsers }>();
  return { ...actual, getWorkerDb: () => ({ execute }) };
});

beforeEach(() => execute.mockReset());

it('claims one generation with the owner, subject kind and pending status in the same statement', async () => {
  const state = createStateDb({ connectionString: 'postgres://state.invalid/export_fixture' });
  const claim = { id: 'outbox-id', version: 'fixture-version' };
  execute
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [claim] })
    .mockResolvedValueOnce({ rows: [claim] })
    .mockResolvedValueOnce({ rows: [] });

  await expect(
    state.claimOutboxGeneration({
      exportId: 'export-id',
      generation: 7,
      operation: 'generate',
      caller: { kind: 'user', kiloUserId: 'owner-id', personalOnly: true },
    })
  ).resolves.toBeNull();
  await expect(
    state.claimOutboxGeneration({
      exportId: 'export-id',
      generation: 8,
      operation: 'generate',
      caller: { kind: 'user', kiloUserId: 'owner-id', personalOnly: true },
    })
  ).resolves.toEqual(claim);
  await expect(
    state.claimOutboxGeneration({
      exportId: 'export-id',
      generation: 8,
      operation: 'generate',
      caller: { kind: 'service' },
    })
  ).resolves.toEqual(claim);
  await expect(
    state.claimOutboxGeneration({
      exportId: 'export-id',
      generation: 8,
      operation: 'generate',
      caller: { kind: 'user', kiloUserId: 'owner-id' },
    })
  ).resolves.toBeNull();

  const dialect = new PgDialect();
  const [personal, service, organizer] = [0, 2, 3].map(index =>
    dialect.sqlToQuery(execute.mock.calls[index]?.[0] as SQL)
  );
  // One statement decides: the row must be unsent, its generation the export's own, the export
  // pending, and for a user caller the export theirs.
  for (const query of [personal, service, organizer]) {
    expect(query.sql).toContain('AND outbox.sent_at IS NULL');
    expect(query.sql).toContain('user_data_exports.dispatch_generation = outbox.generation');
    expect(query.sql).toContain(
      "user_data_exports.status IN ('queued', 'processing', 'finalizing')"
    );
    expect(query.sql).toContain('UPDATE user_data_export_outbox');
  }
  expect(personal.sql).toContain(
    "user_data_exports.subject_type = 'user' AND user_data_exports.kilo_user_id = $4"
  );
  expect(personal.sql).not.toContain('organization_id');
  expect(service.sql).toContain('TRUE');
  expect(service.sql).not.toContain('kilo_user_id');
  expect(service.params).toEqual(['export-id', 8, 'generate']);
  expect(organizer.sql).toContain('organization_id');
  expect(personal.params).toEqual(['export-id', 7, 'generate', 'owner-id']);
});

it('releases a claim with a bounded backoff rather than dropping the dispatch', async () => {
  const state = createStateDb({ connectionString: 'postgres://state.invalid/export_fixture' });
  execute.mockResolvedValueOnce({ rows: [] });
  await state.releaseOutboxClaim({ id: 'outbox-id', version: 'fixture-version' });
  const query = new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0] as SQL);
  expect(query.sql).toContain('attempt_count = attempt_count + 1');
  expect(query.sql).toContain('outbox.updated_at = $2');
  expect(query.params).toEqual(['outbox-id', 'fixture-version']);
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
