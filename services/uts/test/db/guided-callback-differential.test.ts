import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreGuidedSignIn } from '../../src/signin/guided-store';
import { TestDatabase } from './harness';

const intent = '11111111-1111-4111-8111-111111111111';
const launch = Buffer.alloc(32, 1);
const state = Buffer.alloc(32, 2);
const binder = Buffer.alloc(32, 3);
const completion = Buffer.alloc(32, 4);

async function run(first: 'old' | 'new', second: 'old' | 'new') {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    const observer = await db.connect();
    const clients = await Promise.all([db.connect('uts_app_a'), db.connect('uts_app_b')]);
    const pids = await Promise.all(
      clients.map(async client => {
        const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        return rows[0].pid;
      })
    );
    await owner.query(
      `INSERT INTO uts.guided_provider_attempts
      (environment, intent_id, provider, registration, launch_hash, state_hash, binder_hash, expires_at)
      VALUES ('development', $1, 'linkedin', 'fixture', $2, $3, $4, now() + interval '1 minute')`,
      [intent, launch, state, binder]
    );
    const take = (index: number, arm: 'old' | 'new') =>
      arm === 'old'
        ? clients[index]
            .query<{ intent_id: string; flow_id: string | null }>(
              `SELECT * FROM uts.take_guided_provider_callback('development', 'linkedin', 'fixture', $1, $2)`,
              [state, binder]
            )
            .then(result => result.rows[0] ?? null)
        : identityStoreGuidedSignIn(new IdentityStore(clients[index]), 'development').takeCallback(
            'linkedin',
            'fixture',
            state,
            binder
          );
    await owner.query('BEGIN');
    await owner.query(
      'SELECT 1 FROM uts.guided_provider_attempts WHERE intent_id = $1 FOR UPDATE',
      [intent]
    );
    const contenders = Promise.allSettled([take(0, first), take(1, second)]);
    try {
      const deadline = performance.now() + 750;
      for (;;) {
        const { rows } = await observer.query<{ blocked: boolean }>(
          'SELECT bool_and(cardinality(pg_blocking_pids(pid)) > 0) AS blocked FROM unnest($1::int[]) AS p(pid)',
          [pids]
        );
        if (rows[0].blocked) break;
        if (performance.now() > deadline)
          throw new Error('Both callbacks did not reach the row lock');
        await delay(5);
      }
    } finally {
      await owner.query('COMMIT');
    }
    const results = await contenders;
    const winners = results.flatMap(result =>
      result.status === 'fulfilled' && result.value !== null ? [result.value] : []
    );
    expect(results.every(result => result.status === 'fulfilled')).toBe(true);
    expect(winners).toEqual([{ intent_id: intent, flow_id: null }]);
    const settled = await identityStoreGuidedSignIn(
      new IdentityStore(clients[0]),
      'development'
    ).settle(intent, null, completion);
    expect(settled).toBe(true);
    const { rows } = await owner.query(
      `SELECT environment, intent_id, provider, registration,
      launch_hash = $1 AS launch_unchanged, state_hash = $2 AS state_unchanged,
      binder_hash = $3 AS binder_unchanged, callback_started_at < expires_at AS live_callback,
      settled_at >= callback_started_at AS settled_after_callback,
      completion_hash = $4 AS exact_completion, subject, issuer, verified_email, app_organization_id,
      workos_organization_id, workos_connection_id, sso_verified_domain, claimed_at, flow_id,
      import_account_id, import_web_flow_id, import_legacy_provider_subject
      FROM uts.guided_provider_attempts`,
      [launch, state, binder, completion]
    );
    expect(rows).toEqual([
      expect.objectContaining({
        launch_unchanged: true,
        state_unchanged: true,
        binder_unchanged: true,
        live_callback: true,
        settled_after_callback: true,
        exact_completion: true,
      }),
    ]);
    return { winners, rows };
  } finally {
    await db.drop();
  }
}

it('takes one callback across old, new and mixed writers after both sessions reach the row lock', async () => {
  const base = await run('old', 'old');
  expect(await run('old', 'old')).toEqual(base);
  expect(await run('new', 'new')).toEqual(base);
  expect(await run('old', 'new')).toEqual(base);
  expect(await run('new', 'old')).toEqual(base);
});
