import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { pg } from '@kilocode/db/client';
import { createStateDb, type OutboxClaim } from '../../src/databases';
import { processScheduledExportWork } from '../../src/worker';

const suffix = crypto.randomUUID().replaceAll('-', '');
const kiloUserId = `oauth/export-claim-${suffix}`;
const applicationName = `export-claim-${suffix}`;
let pool: pg.Pool;
let connectionString: string;
let exportId: string;

beforeAll(async () => {
  const address = process.env.POSTGRES_URL;
  if (!address) throw new Error('Set POSTGRES_URL to a migrated local PostgreSQL database');
  const url = new URL(address);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1') {
    throw new Error('Set POSTGRES_URL to a migrated local PostgreSQL database on 127.0.0.1');
  }
  pool = new pg.Pool({ connectionString: url.href, max: 2 });
  url.searchParams.set('application_name', applicationName);
  connectionString = url.href;
  await pool.query(
    `INSERT INTO kilocode_users
       (id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id)
     VALUES ($1, $2, 'Export Claim Test', 'https://example.test/avatar.png', $3)`,
    [kiloUserId, `export-claim-${suffix}@example.test`, `cus_test_${suffix}`]
  );
});

beforeEach(async () => {
  exportId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO user_data_exports (id, kilo_user_id, snapshot_at)
     VALUES ($1, $2, now())`,
    [exportId, kiloUserId]
  );
  await pool.query('INSERT INTO user_data_export_outbox (export_id, generation) VALUES ($1, 0)', [
    exportId,
  ]);
});

afterEach(async () => {
  if (pool && exportId) await pool.query('DELETE FROM user_data_exports WHERE id = $1', [exportId]);
});

afterAll(async () => {
  if (!pool) return;
  try {
    await pool.query('DELETE FROM kilocode_users WHERE id = $1', [kiloUserId]);
  } finally {
    await pool.end();
  }
});

it('gives one claim to two competing connections and restores the row on release', async () => {
  const browser = createStateDb({ connectionString });
  const scheduler = createStateDb({ connectionString });
  const target = { exportId, generation: 0, operation: 'generate' } as const;
  const blocker = await pool.connect();
  let claims: Promise<PromiseSettledResult<OutboxClaim | null>[]> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM user_data_export_outbox WHERE export_id = $1 FOR UPDATE', [
      exportId,
    ]);
    claims = Promise.allSettled([
      browser.claimOutboxGeneration({
        ...target,
        caller: { kind: 'user', kiloUserId, personalOnly: true },
      }),
      scheduler.claimOutboxGeneration({ ...target, caller: { kind: 'service' } }),
    ]);
    await expect
      .poll(async () => {
        const result = await pool.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
           WHERE application_name = $1 AND wait_event_type = 'Lock'`,
          [applicationName]
        );
        return result.rows[0]?.waiting;
      })
      .toBe(2);
  } finally {
    await blocker.query('ROLLBACK').finally(() => blocker.release());
    await claims;
  }
  const results = await claims;
  expect(results).toEqual(
    expect.arrayContaining([
      { status: 'fulfilled', value: expect.objectContaining({ id: expect.any(String) }) },
      { status: 'fulfilled', value: null },
    ])
  );
  const winner = results.find(result => result.status === 'fulfilled' && result.value !== null);
  if (winner?.status !== 'fulfilled' || winner.value === null) throw new Error('Missing claim');

  await browser.releaseOutboxClaim(winner.value);
  const { rows } = await pool.query(
    `SELECT sent_at, attempt_count, available_at > now() AS backed_off
     FROM user_data_export_outbox WHERE export_id = $1 AND generation = 0`,
    [exportId]
  );
  expect(rows).toEqual([{ sent_at: null, attempt_count: 1, backed_off: true }]);
  await expect(
    scheduler.claimOutboxGeneration({ ...target, caller: { kind: 'service' } })
  ).resolves.toBeNull();

  await pool.query('UPDATE user_data_export_outbox SET available_at = now() WHERE export_id = $1', [
    exportId,
  ]);
  await expect(
    browser.claimOutboxGeneration({ ...target, caller: { kind: 'user', kiloUserId } })
  ).resolves.toEqual(expect.objectContaining({ id: winner.value.id }));
});

it('rejects a generation that advanced since the scheduler read its outbox row', async () => {
  const state = createStateDb({ connectionString });
  const pending = await state.pendingOutbox();
  expect(pending).toContainEqual(expect.objectContaining({ export_id: exportId, generation: 0 }));

  await pool.query('UPDATE user_data_exports SET dispatch_generation = 1 WHERE id = $1', [
    exportId,
  ]);
  await pool.query('INSERT INTO user_data_export_outbox (export_id, generation) VALUES ($1, 1)', [
    exportId,
  ]);

  const input = { exportId, operation: 'generate', caller: { kind: 'service' } } as const;
  await expect(state.claimOutboxGeneration({ ...input, generation: 0 })).resolves.toBeNull();
  await expect(state.claimOutboxGeneration({ ...input, generation: 1 })).resolves.toEqual(
    expect.objectContaining({ id: expect.any(String) })
  );
});

it('redispatches an abandoned lease and prevents the old producer from settling the new lease', async () => {
  const state = createStateDb({ connectionString });
  const abandoned = await state.claimOutboxGeneration({
    exportId,
    generation: 0,
    operation: 'generate',
    caller: { kind: 'user', kiloUserId, personalOnly: true },
  });
  if (abandoned === null) throw new Error('Missing initial claim');

  const sendBatch = vi.fn(async () => {
    await state.completeOutboxClaim(abandoned);
    await state.releaseOutboxClaim(abandoned);
    const { rows } = await pool.query(
      'SELECT sent_at, attempt_count FROM user_data_export_outbox WHERE id = $1',
      [abandoned.id]
    );
    expect(rows).toEqual([{ sent_at: null, attempt_count: 0 }]);
    return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
  });
  const env = {
    EXPORT_BUCKET: { delete: vi.fn(), resumeMultipartUpload: vi.fn() },
    EXPORT_QUEUE: { sendBatch },
  };
  await processScheduledExportWork(env, state);
  expect(sendBatch).not.toHaveBeenCalled();

  await pool.query(
    "UPDATE user_data_export_outbox SET available_at = now() - interval '1 second' WHERE id = $1",
    [abandoned.id]
  );
  await processScheduledExportWork(env, state);
  expect(sendBatch).toHaveBeenCalledExactlyOnceWith([
    {
      body: {
        version: 1,
        operation: 'generate',
        exportId,
        generation: 0,
      },
    },
  ]);

  const { rows } = await pool.query(
    'SELECT sent_at, attempt_count FROM user_data_export_outbox WHERE id = $1',
    [abandoned.id]
  );
  expect(rows).toEqual([{ sent_at: expect.any(Date), attempt_count: 0 }]);
  await processScheduledExportWork(env, state);
  expect(sendBatch).toHaveBeenCalledTimes(1);
});

it('queues the archive of every export it fails, and of no other', async () => {
  const state = createStateDb({ connectionString });
  const leaseToken = crypto.randomUUID();
  const objectKey = `exports/${exportId}/kilo-data-export.jsonl.gz`;
  const queued = async () => {
    const { rows } = await pool.query<{ due: boolean }>(
      'SELECT available_at <= now() AS due FROM user_data_export_object_deletions WHERE object_key = $1',
      [objectKey]
    );
    return rows;
  };
  const reset = (attempts: number, lease: string) =>
    pool.query(
      `UPDATE user_data_exports SET status = 'processing', failure_code = NULL,
         last_error_redacted = NULL, attempt_count = $2, lease_token = $3,
         lease_expires_at = now() + $4::interval WHERE id = $1`,
      [exportId, attempts, leaseToken, lease]
    );
  const clear = () =>
    pool.query('DELETE FROM user_data_export_object_deletions WHERE object_key = $1', [objectKey]);

  try {
    await reset(1, '10 minutes');
    await state.markFailed(exportId, 99);
    expect(await queued()).toEqual([]);

    await state.markFailed(exportId, 0);
    expect(await queued()).toEqual([{ due: true }]);
    await clear();

    await reset(1, '10 minutes');
    await state.markLeasedExportFailed({
      exportId,
      generation: 0,
      leaseToken,
      failureCode: 'fixture',
      redactedMessage: 'fixture',
    });
    expect(await queued()).toEqual([{ due: true }]);
    await clear();

    await reset(5, '-1 minute');
    await state.reconcile();
    expect(await queued()).toEqual([{ due: true }]);
  } finally {
    await clear();
  }
});
