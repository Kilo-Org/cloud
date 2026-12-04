import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { issueDiscordStreamTicket, readDiscordStreamLink, redeemDiscordStreamTicket, registerDiscordStreamRun } from '../../src/tickets/discord-stream-store';
import { insertAccount, randomHash, TestDatabase } from './harness';

let db: TestDatabase;
beforeAll(async () => { db = await TestDatabase.create(); });
afterAll(async () => db?.drop());

async function capture(arm: 'sql' | 'drizzle') {
  const owner = await db.connectAsOwner();
  const client = await db.connect('uts_app_a');
  const contender = await db.connect('uts_app_b');
  const store = new IdentityStore(client);
  const competingStore = new IdentityStore(contender);
  const rootId = randomUUID();
  const runId = randomUUID();
  const unrelated = randomUUID();
  const subject = await insertAccount(owner);
  const scope = 'cloud-agent-next:discord.session.launch';
  const deadline = Math.floor(Date.now() / 1000) + 30;
  const environment = 'development';
  await owner.query(`INSERT INTO uts.workflow_grants (id, account_id, purpose, requesting_workload, client_id, allowed_scopes)
    VALUES ($1, $2, 'discord-bot', 'web', 'kilo-web', ARRAY[$3::text])`, [rootId, subject, scope]);
  await owner.query(`INSERT INTO uts.work_sources (grant_id, environment, kind, audience, target, principal)
    VALUES ($1, 'development', 'installation', 'discord', 'fixture-installation', 'session')`, [rootId]);
  await owner.query(`INSERT INTO uts.bot_runtime_delegations (id, environment, work_grant_id, launch_scope,
    launch_issued_at, launch_kid, deadline, pepper_generation, pepper_tag)
    VALUES ($1, 'development', $2, $3, now(), 'fixture-kid', to_timestamp($4), 1, $5)`,
    [runId, rootId, scope, deadline, randomHash()]);
  const registration = { runId, kiloSessionId: 'fixture-session', subject, organizationId: null,
    payerId: subject, payerOrganizationId: null, rootId, deadline };
  const register = async (kiloSessionId: string) => arm === 'drizzle'
    ? store.transaction(tx => registerDiscordStreamRun(tx, environment, { ...registration, kiloSessionId }))
    : (await client.query<{ reference: string | null }>(`SELECT uts.register_discord_stream_run(
      'development', $1, $2, $3, NULL, $3, NULL, $4, to_timestamp($5)) AS reference`,
      [runId, kiloSessionId, subject, rootId, deadline])).rows[0].reference;
  const reference = await register(registration.kiloSessionId);
  if (!reference) throw new Error('expected registration');
  const sameRegistration = await register(registration.kiloSessionId) === reference;
  const differentRegistration = await register('different-session');
  const first = randomHash();
  const last = randomHash();
  const issue = async (hash: Buffer, root: string) => arm === 'drizzle'
    ? store.transaction(tx => issueDiscordStreamTicket(tx, environment, reference, hash, root))
    : (await client.query<{ accepted: boolean }>(`SELECT uts.issue_discord_stream_ticket('development', $1, $2, $3) AS accepted`,
      [reference, hash, root])).rows[0].accepted;
  const read = async (hash: Buffer) => arm === 'drizzle'
    ? store.transaction(tx => readDiscordStreamLink(tx, environment, { hash, runId }))
    : (await client.query(`SELECT * FROM uts.read_discord_stream_link('development', NULL, $1, $2)`, [hash, runId])).rows[0] ?? null;
  const wrongRoot = await issue(first, unrelated);
  const issued = [await issue(first, rootId), await issue(last, rootId)];
  const superseded = await read(first);
  const link = await read(last);
  expect(link).toEqual({ grantId: rootId, subject, organizationId: null, purpose: 'discord-bot', target: 'fixture-installation' });
  const before = await owner.query<{ bounded: boolean }>(`SELECT expires_at <= to_timestamp($2) AS bounded
    FROM uts.discord_run_stream_tickets WHERE run_id = $1`, [runId, deadline]);
  const redeem = async (login: typeof client, sessionStore: IdentityStore) => arm === 'drizzle'
    ? sessionStore.transaction(tx => redeemDiscordStreamTicket(tx, environment, last, runId, rootId))
    : (await login.query(`SELECT * FROM uts.redeem_discord_stream_ticket('development', $1, $2, $3)`,
      [last, runId, rootId])).rows[0] ?? null;
  const race = await Promise.all([redeem(client, store), redeem(contender, competingStore)]);
  expect(race).toEqual(expect.arrayContaining([null, { runId, kiloSessionId: 'fixture-session', subject, organizationId: null }]));
  const after = await owner.query('SELECT 1 FROM uts.discord_run_stream_tickets WHERE run_id = $1', [runId]);
  const registrationRows = await owner.query(`SELECT kilo_session_id, payer_id = $2 AS retained_payer, payer_org
    FROM uts.discord_run_streams WHERE run_id = $1`, [runId, subject]);
  return { sameRegistration, differentRegistration, wrongRoot, issued, superseded, before: before.rows,
    afterCount: after.rowCount, registration: registrationRows.rows };
}

it('preserves stream registration, binding, supersession and one-time redemption', async () => {
  const legacy = await capture('sql');
  expect(legacy).toEqual({ sameRegistration: true, differentRegistration: null, wrongRoot: false,
    issued: [true, true], superseded: null, before: [{ bounded: true }], afterCount: 0,
    registration: [{ kilo_session_id: 'fixture-session', retained_payer: true, payer_org: null }] });
  expect(await capture('sql')).toEqual(legacy);
  expect(await capture('drizzle')).toEqual(legacy);
});
