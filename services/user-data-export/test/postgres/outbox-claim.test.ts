import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { pg } from '@kilocode/db/client';
import { createStateDb } from '../../src/databases';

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
  let claims: Promise<PromiseSettledResult<boolean>[]> | undefined;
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
  expect(await claims).toEqual(
    expect.arrayContaining([
      { status: 'fulfilled', value: true },
      { status: 'fulfilled', value: false },
    ])
  );

  await browser.releaseOutboxClaim(exportId, 0);
  const { rows } = await pool.query(
    `SELECT sent_at, attempt_count, available_at > now() AS backed_off
     FROM user_data_export_outbox WHERE export_id = $1 AND generation = 0`,
    [exportId]
  );
  expect(rows).toEqual([{ sent_at: null, attempt_count: 1, backed_off: true }]);
  await expect(
    scheduler.claimOutboxGeneration({ ...target, caller: { kind: 'service' } })
  ).resolves.toBe(false);

  await pool.query('UPDATE user_data_export_outbox SET available_at = now() WHERE export_id = $1', [
    exportId,
  ]);
  await expect(
    browser.claimOutboxGeneration({ ...target, caller: { kind: 'user', kiloUserId } })
  ).resolves.toBe(true);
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
  await expect(state.claimOutboxGeneration({ ...input, generation: 0 })).resolves.toBe(false);
  await expect(state.claimOutboxGeneration({ ...input, generation: 1 })).resolves.toBe(true);
});
