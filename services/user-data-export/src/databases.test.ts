import { beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseTypeParsers } from '@kilocode/db/client';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  USER_DATA_EXPORT_LEASED_STATUS_SQL,
  USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS,
  USER_DATA_EXPORT_MAX_LEASE_ATTEMPTS,
} from '@kilocode/worker-uts-auth';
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

it('claims due outbox rows in one locked, set-based lease statement', async () => {
  const state = createStateDb({ connectionString: 'postgres://state.invalid/export_fixture' });
  const rows = [
    { id: 'outbox-1', export_id: 'export-1', generation: 1, version: 'v1' },
    { id: 'outbox-2', export_id: 'export-2', generation: 2, version: 'v2' },
  ];
  execute.mockResolvedValueOnce({ rows });

  await expect(state.claimPendingOutbox()).resolves.toEqual(rows);

  const query = new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0] as SQL);
  expect(query.sql).toContain('FOR UPDATE OF outbox SKIP LOCKED');
  expect(query.sql).toContain('outbox.sent_at IS NULL');
  expect(query.sql).toContain("exports.status IN ('queued', 'processing', 'finalizing')");
  expect(query.sql).toContain('updated_at = GREATEST(clock_timestamp()');
  expect(query.sql).toContain('RETURNING outbox.id, outbox.export_id, outbox.generation');
});

it('completes and releases outbox claims in one fenced set-based update each', async () => {
  const state = createStateDb({ connectionString: 'postgres://state.invalid/export_fixture' });
  const claims = [
    { id: 'outbox-1', version: 'v1' },
    { id: 'outbox-2', version: 'v2' },
  ];

  await state.completeOutboxClaims(claims);
  await state.releaseOutboxClaims(claims);

  const dialect = new PgDialect();
  const completed = dialect.sqlToQuery(execute.mock.calls[0]?.[0] as SQL);
  const released = dialect.sqlToQuery(execute.mock.calls[1]?.[0] as SQL);
  for (const query of [completed, released]) {
    expect(query.sql).toContain('unnest($1::uuid[], $2::timestamptz[])');
    expect(query.sql).toContain('outbox.updated_at = claimed.version');
    expect(query.sql).toContain('outbox.sent_at IS NULL');
    expect(query.sql).toContain('outbox.available_at > clock_timestamp()');
    expect(query.sql).toContain('updated_at = GREATEST(clock_timestamp()');
    expect(query.params).toEqual([
      ['outbox-1', 'outbox-2'],
      ['v1', 'v2'],
    ]);
  }
  expect(completed.sql).toContain('sent_at = clock_timestamp()');
  expect(released.sql).toContain('attempt_count = attempt_count + 1');
});

it('queues the archive key in the same statement that fails an export', async () => {
  const state = createStateDb({ connectionString: 'postgres://state.invalid/export_fixture' });
  execute.mockResolvedValue({ rows: [] });

  await state.markFailed('export-id', 3);
  await state.markLeasedExportFailed({
    exportId: 'export-id',
    generation: 3,
    leaseToken: 'lease',
    failureCode: 'code',
    redactedMessage: 'message',
  });
  await state.reconcile();

  const dialect = new PgDialect();
  const failing = execute.mock.calls
    .map(([statement]) => dialect.sqlToQuery(statement as SQL).sql)
    .filter(statement => statement.includes("SET status = 'failed'"));
  expect(failing).toHaveLength(3);
  for (const statement of failing) {
    expect(statement).toContain('INSERT INTO user_data_export_object_deletions');
    expect(statement).toContain('ON CONFLICT (object_key) DO UPDATE');
  }
});

it('uses the shared leased-status subset and lease-attempt limit in lifecycle queries', async () => {
  const state = createStateDb({ connectionString: 'postgres://state.invalid/export_fixture' });
  execute.mockResolvedValue({ rows: [] });

  await state.markLeasedExportFailed({
    exportId: 'export-id',
    generation: 3,
    leaseToken: 'lease',
    failureCode: 'code',
    redactedMessage: 'message',
  });
  await state.releaseForRetry('export-id', 3, 'lease');
  await state.reconcile();

  const dialect = new PgDialect();
  const queries = execute.mock.calls.map(([statement]) => dialect.sqlToQuery(statement as SQL));
  expect(queries).toHaveLength(4);
  for (const query of queries) {
    expect(query.sql).toContain(`status IN (${USER_DATA_EXPORT_LEASED_STATUS_SQL})`);
  }
  expect(USER_DATA_EXPORT_LEASED_STATUS_SQL).toBe("'processing', 'finalizing'");
  expect(USER_DATA_EXPORT_MAX_LEASE_ATTEMPTS).toBe(5);
  expect(queries[2]?.params).toEqual([USER_DATA_EXPORT_MAX_LEASE_ATTEMPTS]);
  expect(queries[3]?.params).toContain(USER_DATA_EXPORT_MAX_LEASE_ATTEMPTS);
  expect(queries[2]?.sql).not.toContain('attempt_count >= 5');
  expect(queries[3]?.sql).not.toContain('attempt_count < 5');
});

it('returns without querying when batch outbox, expiry, multipart or deletion inputs are empty', async () => {
  const state = createStateDb({ connectionString: 'postgres://state.invalid/export_fixture' });

  await state.completeOutboxClaims([]);
  await state.releaseOutboxClaims([]);
  await state.markExportsExpired([]);
  await state.clearMultipartUploads([]);
  await state.completeObjectDeletions([]);
  await state.recordObjectDeletionFailures([]);

  expect(execute).not.toHaveBeenCalled();
});

it('marks expired exports and clears multipart references with set-based ANY statements', async () => {
  const state = createStateDb({ connectionString: 'postgres://state.invalid/export_fixture' });
  const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];

  await state.markExportsExpired(ids);
  await state.clearMultipartUploads(ids);

  const dialect = new PgDialect();
  const expired = dialect.sqlToQuery(execute.mock.calls[0]?.[0] as SQL);
  const cleared = dialect.sqlToQuery(execute.mock.calls[1]?.[0] as SQL);
  expect(expired.sql).toContain('UPDATE user_data_exports');
  expect(expired.sql).toContain('id = ANY($1::uuid[])');
  expect(expired.sql).toContain("status = 'ready' AND expires_at <= now()");
  expect(expired.params).toEqual([ids]);
  expect(cleared.sql).toContain('UPDATE user_data_exports');
  expect(cleared.sql).toContain('id = ANY($1::uuid[])');
  expect(cleared.sql).toContain("status = 'failed'");
  expect(cleared.params).toEqual([ids]);
});

it('deletes and backs off object tombstones with set-based ANY statements', async () => {
  const state = createStateDb({ connectionString: 'postgres://state.invalid/export_fixture' });
  const keys = ['exports/a/file.gz', 'exports/b/file.gz'];

  await state.completeObjectDeletions(keys);
  await state.recordObjectDeletionFailures(keys);

  const dialect = new PgDialect();
  const completed = dialect.sqlToQuery(execute.mock.calls[0]?.[0] as SQL);
  const failed = dialect.sqlToQuery(execute.mock.calls[1]?.[0] as SQL);
  expect(completed.sql).toContain('DELETE FROM user_data_export_object_deletions');
  expect(completed.sql).toContain('object_key = ANY($1::text[])');
  expect(completed.params).toEqual([keys]);
  expect(failed.sql).toContain('UPDATE user_data_export_object_deletions');
  expect(failed.sql).toContain('object_key = ANY($1::text[])');
  expect(failed.sql).toContain('attempt_count = attempt_count + 1');
  expect(failed.params).toEqual([keys]);
});

it('shares one bounded retry-backoff expression across all retry updates', async () => {
  const state = createStateDb({ connectionString: 'postgres://state.invalid/export_fixture' });
  execute.mockResolvedValue({ rows: [] });

  await state.releaseOutboxClaim({ id: 'outbox-id', version: 'fixture-version' });
  await state.releaseOutboxClaims([{ id: 'outbox-id', version: 'fixture-version' }]);
  await state.recordObjectDeletionFailures(['exports/a/file.gz']);

  const dialect = new PgDialect();
  expect(execute).toHaveBeenCalledTimes(3);
  for (const [statement] of execute.mock.calls) {
    const normalized = dialect.sqlToQuery(statement as SQL).sql.replace(/\s+/g, ' ');
    expect(normalized).toContain(
      'available_at = now() + make_interval( secs => LEAST(3600, 30 * power(2, LEAST(attempt_count, 7)))::integer )'
    );
  }
});

it('polls pending notifications through literal single-status branches', async () => {
  // The Worker database client is mocked, so the binding only needs a placeholder value.
  const state = createStateDb({ connectionString: 'state-db-fixture' });
  execute.mockResolvedValueOnce({ rows: [{ id: 'export-1' }] });

  await expect(state.pendingNotifications()).resolves.toEqual([{ id: 'export-1' }]);

  const query = new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0] as SQL);
  expect(query.sql).toContain('AND email_attempt_count < $1');
  expect(query.sql).toContain('AND email_attempt_count < $2');
  expect(query.sql).toContain("AND email_status = 'pending'");
  expect(query.sql).toContain("AND email_status = 'sending' AND email_lease_expires_at < now()");
  expect(query.sql).toContain('UNION ALL');
  expect(query.sql).not.toMatch(/email_status\s*=\s*'pending'\s+OR\b/);
  expect(query.params).toEqual([
    USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS,
    USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS,
  ]);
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
