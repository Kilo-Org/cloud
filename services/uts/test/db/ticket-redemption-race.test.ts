import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreTickets } from '../../src/tickets/store';
import { insertAccount, randomHash, TestDatabase } from './harness';

let db: TestDatabase;
let owner: pg.Client;
let racers: [pg.Client, pg.Client];
beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  racers = [await db.connect('uts_app_a'), await db.connect('uts_app_b')];
});
afterAll(async () => db?.drop());

async function runRace(arms: readonly ['old' | 'new', 'old' | 'new']) {
  const user = await insertAccount(owner);
  const hash = randomHash();
  const {
    rows: [browser],
  } = await owner.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions
    (account_id, auth_time, amr, handle_hash, handle_issued_at, handle_auth_time, handle_amr,
      expires_at, idle_expires_at)
    VALUES ($1, now(), '{passkey}', $2, now(), now(), '{passkey}',
      now() + interval '20 minutes', now() + interval '20 minutes') RETURNING id`,
    [user, randomHash()]
  );
  await owner.query(
    `INSERT INTO uts.tickets
    (ticket_hash, purpose, audience, account_id, resource, expires_at, client_id, web_session_id)
    VALUES ($1, 'preview', 'cloud-agent-preview', $2, '/fixture', now() + interval '1 minute', 'kilo-web', $3)`,
    [hash, user, browser.id]
  );
  const pids = await Promise.all(
    racers.map(async client => {
      const {
        rows: [row],
      } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      return row.pid;
    })
  );
  await owner.query('BEGIN');
  await owner.query('SELECT ticket_hash FROM uts.tickets WHERE ticket_hash = $1 FOR UPDATE', [
    hash,
  ]);
  async function redeem(client: pg.Client, arm: 'old' | 'new') {
    if (arm === 'new') {
      const result = await identityStoreTickets(new IdentityStore(client)).redeem(
        'development',
        hash,
        'cloud-agent-preview',
        'preview',
        '/fixture'
      );
      return result.outcome === 'unknown'
        ? null
        : {
            user: result.accountId,
            parent: result.grantId,
            purpose: result.purpose,
            resource: result.resource,
            client: result.clientId,
            org: result.orgId,
          };
    }
    const {
      rows: [result],
    } = await client.query(
      `SELECT * FROM uts.redeem_ticket(
      'development', $1, 'cloud-agent-preview', 'preview', '/fixture')`,
      [hash]
    );
    return result.outcome === 'unknown'
      ? null
      : {
          user: result.ticket_account,
          parent: result.ticket_grant,
          purpose: result.ticket_purpose,
          resource: result.ticket_resource,
          client: result.ticket_client,
          org: result.ticket_org,
        };
  }
  const first = Promise.allSettled([redeem(racers[0], arms[0])]);
  const deadline = performance.now() + 700;
  async function waitForLock(pid: number) {
    for (;;) {
      const {
        rows: [row],
      } = await owner.query<{ waiting: boolean }>(
        'SELECT cardinality(pg_blocking_pids($1)) > 0 AS waiting',
        [pid]
      );
      if (row.waiting) return;
      if (performance.now() > deadline) throw new Error('redemption did not wait on the ticket');
    }
  }
  let second;
  try {
    await waitForLock(pids[0]);
    second = Promise.allSettled([redeem(racers[1], arms[1])]);
    await waitForLock(pids[1]);
  } finally {
    await owner.query('ROLLBACK');
    await first;
    await second;
  }
  expect([...(await first), ...(await second)]).toEqual([
    {
      status: 'fulfilled',
      value: {
        user,
        parent: browser.id,
        purpose: 'preview',
        resource: '/fixture',
        client: 'kilo-web',
        org: null,
      },
    },
    { status: 'fulfilled', value: null },
  ]);
  const { rows: state } = await owner.query(
    `SELECT status, consumed_at IS NOT NULL AS consumed,
    denied_audited_at IS NOT NULL AS reuse_marked FROM uts.tickets WHERE ticket_hash = $1`,
    [hash]
  );
  const { rows: audit } = await owner.query(
    `SELECT event_type,
    event #>> '{data,outcome}' AS outcome,
    event #>> '{data,outcomeDetail}' AS detail,
    event #>> '{data,attributes,grantId}' = $2 AS retained_parent
    FROM uts.audit_events WHERE account_id = $1 ORDER BY id`,
    [user, browser.id]
  );
  return { state, audit };
}

it('returns exactly one ticket under old, Drizzle and rolling-deploy contention', async () => {
  const old = await runRace(['old', 'old']);
  expect(old).toEqual({
    state: [{ status: 'consumed', consumed: true, reuse_marked: true }],
    audit: [
      {
        event_type: 'ai.kilo.uts.ticket.redeemed',
        outcome: 'success',
        detail: null,
        retained_parent: true,
      },
      {
        event_type: 'ai.kilo.uts.ticket.reused',
        outcome: 'denied',
        detail: 'ticket used before',
        retained_parent: true,
      },
    ],
  });
  expect(await runRace(['old', 'old'])).toEqual(old);
  expect(await runRace(['new', 'new'])).toEqual(old);
  expect(await runRace(['old', 'new'])).toEqual(old);
  expect(await runRace(['new', 'old'])).toEqual(old);
});
