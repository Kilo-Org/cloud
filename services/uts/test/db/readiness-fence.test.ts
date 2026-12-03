import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { TestDatabase } from './harness';

let database: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  database = await TestDatabase.create();
  owner = await database.connectAsOwner();
  app = await database.connect('uts_app_a');
});
afterAll(() => database.drop());

async function renew(acceptBy: number, generation: number) {
  const { rows } = await app.query<{ ready: boolean; generation: string }>(
    'SELECT ready, generation FROM uts.renew_web_authority_readiness($1,$2,$3)',
    ['staging', acceptBy, generation]
  );
  return rows[0];
}

async function committed(generation: number) {
  const { rows } = await app.query<{ fresh: boolean }>(
    'SELECT fresh FROM uts.web_authority_readiness_state($1,$2)',
    ['staging', generation]
  );
  return rows[0]?.fresh;
}

async function cutoff(aheadMs: number) {
  const { rows } = await owner.query<{ value: string }>(
    `SELECT (floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint + $1)::text AS value`,
    [aheadMs]
  );
  return Number(rows[0]?.value);
}

it('accepts one monotone renewal and reports only the committed row', async () => {
  const generation = Number(
    (
      await owner.query<{ value: string }>(
        'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text AS value'
      )
    ).rows[0]?.value
  );
  const acceptBy = await cutoff(10_000);
  expect(await renew(acceptBy, generation)).toMatchObject({ ready: true });
  expect(await committed(generation)).toBe(true);
  const { rows } = await app.query(
    'SELECT fresh_until_ms FROM uts.web_authority_readiness_state($1, $2)',
    ['staging', generation]
  );
  expect(rows).toEqual([{ fresh_until_ms: BigInt(acceptBy) }]);
  // The same generation replays only with its own cutoff.
  expect(await renew(await cutoff(9_000), generation)).toMatchObject({ ready: false });
  // A newer generation moves the window forward; an older one never moves back.
  const newer = generation + 5;
  expect(await renew(await cutoff(9_000), newer)).toMatchObject({ ready: true });
  expect(await committed(newer)).toBe(true);
  expect(await committed(generation)).toBeUndefined();
  expect(await renew(await cutoff(9_000), generation)).toMatchObject({ ready: false });
});

it('refuses a cutoff the database clock has already passed or cannot accept', async () => {
  const generation = Number(
    (
      await owner.query<{ value: string }>(
        'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text AS value'
      )
    ).rows[0]?.value
  );
  expect(await renew(await cutoff(-1), generation)).toMatchObject({ ready: false });
  expect(await renew(await cutoff(20_000), generation)).toMatchObject({ ready: false });
  expect(await committed(generation)).toBeUndefined();
});

it('refuses a stale first heartbeat and reports the environment as not fresh', async () => {
  const result = await app.query('SELECT * FROM uts.renew_web_authority_readiness($1, $2, $3)', [
    'development',
    await cutoff(-1),
    1,
  ]);
  expect(result.rows).toEqual([{ ready: false, generation: 0n, fresh_until_ms: null }]);
  const state = await app.query('SELECT * FROM uts.web_authority_readiness_state($1, $2)', [
    'development',
    0,
  ]);
  expect(state.rows).toEqual([{ fresh: false, generation: 0n, fresh_until_ms: null }]);
});

it('keeps the pinned read and retires only the legacy boolean writer', async () => {
  await owner.query("UPDATE uts.web_authority_readiness SET fresh_until = '-infinity'");
  expect(
    (await app.query<{ ready: boolean }>("SELECT uts.bulk_import_ready('staging', false) AS ready"))
      .rows[0]?.ready
  ).toBe(false);
  await expect(app.query("SELECT uts.bulk_import_ready('staging', true)")).rejects.toMatchObject({
    code: '42501',
  });
  const generation = Number(
    (
      await owner.query<{ value: string }>(
        'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text AS value'
      )
    ).rows[0]?.value
  );
  expect(await renew(await cutoff(10_000), generation)).toMatchObject({ ready: true });
  expect(
    (await app.query<{ ready: boolean }>("SELECT uts.bulk_import_ready('staging', false) AS ready"))
      .rows[0]?.ready
  ).toBe(true);
});

it('rejects an environment outside the readiness contract', async () => {
  const unknown = randomUUID();
  await expect(
    app.query('SELECT ready FROM uts.renew_web_authority_readiness($1,$2,$3)', [
      unknown,
      await cutoff(5_000),
      1,
    ])
  ).rejects.toThrow(/renew_web_authority_readiness/);
});
