import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import {
  issueDiscordStreamTicket,
  redeemDiscordStreamTicket,
  registerDiscordStreamRun,
} from '../../src/tickets/discord-stream-store';
import { insertAccount, randomHash, sqlStateOf, TestDatabase } from './harness';

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(() => db?.drop());

const environment = 'development';
const scope = 'cloud-agent-next:discord.session.launch';

it('refuses direct deletes of live tickets and clearing a consumption stamp', async () => {
  const store = new IdentityStore(app);
  const rootId = randomUUID();
  const runId = randomUUID();
  const subject = await insertAccount(owner);
  const deadline = Math.floor(Date.now() / 1000) + 30;
  await owner.query(
    `INSERT INTO uts.workflow_grants (id, account_id, purpose, requesting_workload, client_id, allowed_scopes)
    VALUES ($1, $2, 'discord-bot', 'web', 'kilo-web', ARRAY[$3::text])`,
    [rootId, subject, scope]
  );
  await owner.query(
    `INSERT INTO uts.work_sources (grant_id, environment, kind, audience, target, principal)
    VALUES ($1, 'development', 'installation', 'discord', 'fixture-installation', 'session')`,
    [rootId]
  );
  await owner.query(
    `INSERT INTO uts.bot_runtime_delegations (id, environment, work_grant_id, launch_scope,
    launch_issued_at, launch_kid, deadline, pepper_generation, pepper_tag)
    VALUES ($1, 'development', $2, $3, now(), 'fixture-kid', to_timestamp($4), 1, $5)`,
    [runId, rootId, scope, deadline, randomHash()]
  );
  const reference = await store.transaction(tx =>
    registerDiscordStreamRun(
      tx,
      environment,
      {
        runId,
        kiloSessionId: 'fixture-session',
        subject,
        organizationId: null,
        payerId: subject,
        payerOrganizationId: null,
        rootId,
        deadline,
      },
      null
    )
  );
  if (!reference) throw new Error('expected registration');
  const live = randomHash();
  const consumed = randomHash();
  expect(
    await store.transaction(tx =>
      issueDiscordStreamTicket(tx, environment, reference, live, rootId, null)
    )
  ).toBe(true);
  expect(
    await sqlStateOf(() =>
      app.query('DELETE FROM uts.discord_run_stream_tickets WHERE ticket_hash = $1', [live])
    )
  ).toBe('23514');
  expect(
    await store.transaction(tx =>
      issueDiscordStreamTicket(tx, environment, reference, consumed, rootId, null)
    )
  ).toBe(true);

  await app.query(
    'UPDATE uts.discord_run_stream_tickets SET consumed_at = now() WHERE ticket_hash = $1',
    [consumed]
  );
  expect(
    await sqlStateOf(() =>
      app.query(
        'UPDATE uts.discord_run_stream_tickets SET consumed_at = NULL WHERE ticket_hash = $1',
        [consumed]
      )
    )
  ).toBe('23514');

  const terminal = await app.query(
    'DELETE FROM uts.discord_run_stream_tickets WHERE ticket_hash = $1',
    [consumed]
  );
  expect(terminal.rowCount).toBe(1);

  const expired = randomHash();
  await owner.query(
    `INSERT INTO uts.discord_run_stream_tickets (ticket_hash, run_id, expires_at)
    VALUES ($1, $2, now() - interval '1 second')`,
    [expired, runId]
  );
  const stale = await app.query(
    'DELETE FROM uts.discord_run_stream_tickets WHERE ticket_hash = $1',
    [expired]
  );
  expect(stale.rowCount).toBe(1);
});

it('audits a stream ticket issue and its redemption with a hashed reference', async () => {
  const store = new IdentityStore(app);
  const rootId = randomUUID();
  const runId = randomUUID();
  const subject = await insertAccount(owner);
  const deadline = Math.floor(Date.now() / 1000) + 30;
  await owner.query(
    `INSERT INTO uts.workflow_grants (id, account_id, purpose, requesting_workload, client_id, allowed_scopes)
    VALUES ($1, $2, 'discord-bot', 'web', 'kilo-web', ARRAY[$3::text])`,
    [rootId, subject, scope]
  );
  await owner.query(
    `INSERT INTO uts.work_sources (grant_id, environment, kind, audience, target, principal)
    VALUES ($1, 'development', 'installation', 'discord', 'fixture-installation', 'session')`,
    [rootId]
  );
  await owner.query(
    `INSERT INTO uts.bot_runtime_delegations (id, environment, work_grant_id, launch_scope,
    launch_issued_at, launch_kid, deadline, pepper_generation, pepper_tag)
    VALUES ($1, 'development', $2, $3, now(), 'fixture-kid', to_timestamp($4), 1, $5)`,
    [runId, rootId, scope, deadline, randomHash()]
  );
  const reference = await store.transaction(tx =>
    registerDiscordStreamRun(
      tx,
      environment,
      {
        runId,
        kiloSessionId: 'fixture-session',
        subject,
        organizationId: null,
        payerId: subject,
        payerOrganizationId: null,
        rootId,
        deadline,
      },
      null
    )
  );
  if (!reference) throw new Error('expected registration');
  const ticket = randomHash();
  expect(
    await store.transaction(tx =>
      issueDiscordStreamTicket(tx, environment, reference, ticket, rootId, null)
    )
  ).toBe(true);
  expect(
    await store.transaction(tx =>
      redeemDiscordStreamTicket(tx, environment, ticket, runId, rootId, null)
    )
  ).toMatchObject({ runId, subject });
  const { rows } = await owner.query<{ event_type: string; ref: string; run: string }>(
    `SELECT event_type, event #>> '{data,attributes,ticketRef}' AS ref,
       event #>> '{data,attributes,runId}' AS run
     FROM uts.audit_events WHERE account_id = $1 ORDER BY id`,
    [subject]
  );
  const ref = ticket.toString('base64url').slice(0, 8);
  expect(rows).toEqual([
    { event_type: 'ai.kilo.uts.discord_stream.registered', ref: null, run: runId },
    { event_type: 'ai.kilo.uts.ticket.issued', ref, run: runId },
    { event_type: 'ai.kilo.uts.ticket.redeemed', ref, run: runId },
  ]);
});
