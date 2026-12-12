import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { freshReadiness, renewReadiness } from '../../src/subjects/readiness-store';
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

async function renew(
  acceptBy: number,
  generation: number,
  environment: 'development' | 'production' = 'production'
) {
  const ready = await renewReadiness(new IdentityStore(app), environment, {
    accept_by: acceptBy,
    generation,
  });
  const { rows } = await app.query<{ generation: string }>(
    'SELECT generation::text AS generation FROM uts.web_authority_readiness WHERE environment = $1',
    [environment]
  );
  return { ready, generation: rows[0]?.generation };
}

async function committed(generation: number) {
  const { rows } = await app.query(
    `SELECT 1 FROM uts.web_authority_readiness
     WHERE environment = 'production' AND generation = $1 AND fresh_until > clock_timestamp()`,
    [String(generation)]
  );
  return rows.length === 1 ? true : undefined;
}

async function cutoff(aheadMs: number) {
  const { rows } = await owner.query<{ value: string }>(
    `
    SELECT (floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint + $1)::text AS value
  `,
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
  const { rows } = await app.query<{ fresh_until: string }>(
    "SELECT fresh_until::text FROM uts.web_authority_readiness WHERE environment = 'production' AND generation = $1",
    [String(generation)]
  );
  expect(rows).toHaveLength(1);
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
  const result = await renew(await cutoff(-1), 1, 'development');
  expect(result).toEqual({ ready: false, generation: '0' });
});

it('rejects an environment outside the readiness contract', async () => {
  const unknown = randomUUID();
  await expect(
    renewReadiness(new IdentityStore(app), unknown as never, {
      accept_by: await cutoff(5_000),
      generation: 1,
    })
  ).rejects.toThrow();
});

it('keeps the committed cutoff and generation across fresh, exact, stale and late renewals', async () => {
  const fresh = await cutoff(12_000);
  const expired = await cutoff(-1_000);
  const tooFar = await cutoff(30_000);
  const cases = [
    { accept_by: expired, generation: 1 },
    { accept_by: fresh, generation: 10 },
    { accept_by: fresh, generation: 10 },
    { accept_by: fresh - 1, generation: 10 },
    { accept_by: fresh, generation: 9 },
    { accept_by: tooFar, generation: 11 },
    { accept_by: fresh - 1, generation: 12 },
  ];
  async function capture() {
    const clone = await TestDatabase.create();
    try {
      const login = await clone.connect('uts_app_a');
      const reader = await clone.connect('uts_app_b');
      const snapshot = await clone.connectAsOwner();
      const results = [];
      for (const heartbeat of cases) {
        const written = await renewReadiness(new IdentityStore(login), 'development', heartbeat);
        const accepted =
          written &&
          (await new IdentityStore(reader).drizzle(
            async db => (await freshReadiness(db, 'development', heartbeat.generation)).length === 1
          ));
        const { rows } = await snapshot.query(
          `SELECT environment, generation, fresh_until::text FROM uts.web_authority_readiness WHERE environment = 'development'`
        );
        expect(rows).toHaveLength(1);
        results.push({ accepted, row: rows[0] });
      }
      return results;
    } finally {
      await clone.drop();
    }
  }
  const base = await capture();
  expect(base.map(caseResult => caseResult.accepted)).toEqual([
    false,
    true,
    true,
    false,
    false,
    false,
    true,
  ]);
  expect(await capture()).toEqual(base);
});
