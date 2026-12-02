import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  KiloClawAccessTicketSchema,
  UTS_CLIENT_ASSERTION_TYPE,
  UTS_ENDPOINTS,
  UTS_KILOCLAW_ACCESS_CONSUME_PATH,
  UTS_KILOCLAW_ACCESS_CONSUME_SCOPE,
  UTS_KILOCLAW_ACCESS_ISSUE_PATH,
} from '@kilocode/uts-contracts';
import { SignJWT, generateKeyPair } from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { TestDatabase, insertAccount, insertBrowserSession } from './harness';
import {
  consumeKiloClawAccessTicket,
  issueKiloClawAccessTicket,
} from '../../src/tickets/kiloclaw-access';

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(() => db.drop());

type TicketFixture = {
  account: string;
  session: string;
  handle: Buffer;
  org: string | null;
  hash: Buffer;
  jkt: Buffer;
  jti: string;
  instance: string;
  host: string;
  environment: string;
};

async function fixture(org: string | null = null): Promise<TicketFixture> {
  const account = await insertAccount(owner);
  const session = await insertBrowserSession(owner, account);
  const handle = randomBytes(32);
  await owner.query(
    `UPDATE uts.browser_sessions SET handle_hash = $2, handle_issued_at = now(),
       handle_auth_time = now(), handle_amr = '{oauth}' WHERE id = $1`,
    [session, handle]
  );
  return {
    account,
    session,
    handle,
    org,
    hash: randomBytes(32),
    jkt: randomBytes(32),
    jti: randomUUID(),
    instance: randomUUID(),
    host: 'instance.localhost',
    environment: 'development',
  };
}

async function issue(t: TicketFixture) {
  const { rows } = await app.query<{ outcome: string }>(
    `SELECT uts.issue_kiloclaw_access_ticket($1, $2, $3, $4, now() + interval '1 minute',
      $5, $6, $7, $8) AS outcome`,
    [t.environment, t.handle, t.jkt, t.jti, t.hash, t.instance, t.host, t.org]
  );
  return rows[0]?.outcome;
}

async function consume(t: TicketFixture, client = app) {
  const { rows } = await client.query<{ consumed: boolean }>(
    'SELECT uts.consume_kiloclaw_access_ticket($1, $2, $3, $4, $5, $6) AS consumed',
    [t.environment, t.hash, t.instance, t.host, t.org, t.account]
  );
  return rows[0]?.consumed;
}

it('refuses an invalid browser handle and never issues twice from one assertion', async () => {
  const t = await fixture();
  expect(await issue({ ...t, jti: randomUUID(), handle: randomBytes(32) })).toBe('invalid_session');
  expect(await issue(t)).toBe('issued');
  expect(await issue({ ...t, hash: randomBytes(32) })).toBe('assertion_replay');
});

it('does not burn on an incorrect tuple and allows exactly one matching concurrent redemption', async () => {
  const t = await fixture();
  expect(await issue(t)).toBe('issued');
  for (const mismatch of [
    { instance: randomUUID() },
    { host: 'sibling.localhost' },
    { org: randomUUID() },
    { account: randomUUID() },
    { environment: 'production' },
  ]) {
    expect(await consume({ ...t, ...mismatch })).toBe(false);
  }
  const another = await db.connect('uts_app_b');
  expect((await Promise.all([consume(t), consume(t, another)])).sort()).toEqual([false, true]);
  expect(await consume(t)).toBe(false);
});

it('requires a live organization membership at issuance and redemption', async () => {
  const t = await fixture(randomUUID());
  expect(await issue({ ...t, jti: randomUUID() })).toBe('org_denied');
  await owner.query(
    `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
     VALUES ($1, $2, 'member', 1)`,
    [t.org, t.account]
  );
  expect(await issue(t)).toBe('issued');
  await owner.query(
    `UPDATE uts.org_memberships SET status = 'removed', removed_at = now()
     WHERE org_id = $1 AND account_id = $2`,
    [t.org, t.account]
  );
  expect(await consume(t)).toBe(false);
});

it('refuses issuance and redemption while organization authority is held, without spending a ticket', async () => {
  const org = randomUUID();
  const t = await fixture(org);
  await owner.query(
    `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
     VALUES ($1, $2, 'member', 1)`,
    [org, t.account]
  );
  expect(await issue(t)).toBe('issued');
  await owner.query('SELECT uts.bulk_import_ready($1, true)', [t.environment]);
  const domain = `${randomUUID()}.example.test`;
  const held = await app.query('SELECT outcome FROM uts.organization_authority_hold($1, $2, $3)', [
    t.environment,
    'web',
    {
      action: 'prepare',
      app_organization_id: org,
      intent_id: randomUUID(),
      predecessor_version: 0,
      mutation_digest: 'a'.repeat(64),
      domains: [domain],
      effect: {
        kind: 'sync',
        actor: 'system:fixture',
        workos_organization_id: `org_${randomUUID()}`,
        workos_connection_ids: [`conn_${randomUUID()}`],
        verified_domains: [domain],
        enforcement: 'required',
      },
    },
  ]);
  expect(held.rows).toEqual([{ outcome: 'prepared' }]);
  expect(await issue({ ...t, hash: randomBytes(32), jti: randomUUID() })).toBe('org_denied');
  expect(await consume(t)).toBe(false);
  const stored = await owner.query(
    'SELECT consumed_at FROM uts.kiloclaw_access_tickets WHERE ticket_hash = $1',
    [t.hash]
  );
  expect(stored.rows).toEqual([{ consumed_at: null }]);
});

it('does not consume a ticket that expires while waiting for its row lock', async () => {
  const t = await fixture();
  expect(await issue(t)).toBe('issued');
  const expires = await owner.query<{ expires_at: Date }>(
    `UPDATE uts.kiloclaw_access_tickets SET expires_at = clock_timestamp() + interval '2 seconds'
     WHERE ticket_hash = $1 RETURNING expires_at`,
    [t.hash]
  );
  const locker = await db.connectAsOwner();
  const holder = (await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
    .pid;
  const redeemer = (await app.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  await locker.query('BEGIN');
  await locker.query(
    'SELECT 1 FROM uts.kiloclaw_access_tickets WHERE ticket_hash = $1 FOR UPDATE',
    [t.hash]
  );
  const pending = consume(t);
  try {
    await vi.waitFor(
      async () => {
        const blocked = await locker.query<{ waiting: boolean }>(
          'SELECT $1::integer = ANY(pg_blocking_pids($2)) AS waiting',
          [holder, redeemer]
        );
        expect(blocked.rows[0]?.waiting).toBe(true);
      },
      { timeout: 1000 }
    );
    await locker.query(
      `SELECT pg_sleep(greatest(0, extract(epoch FROM $1::timestamptz - clock_timestamp())) + 0.05)`,
      [expires.rows[0].expires_at]
    );
  } finally {
    await locker.query('ROLLBACK');
  }
  expect(await pending).toBe(false);
  const stored = await owner.query(
    'SELECT consumed_at FROM uts.kiloclaw_access_tickets WHERE ticket_hash = $1',
    [t.hash]
  );
  expect(stored.rows).toEqual([{ consumed_at: null }]);
  await owner.query('DELETE FROM uts.kiloclaw_access_tickets WHERE ticket_hash = $1', [t.hash]);
});

it('refuses expired and ended-session tickets and deletes expired storage', async () => {
  const t = await fixture();
  expect(await issue(t)).toBe('issued');
  const expired = { ...t, hash: randomBytes(32), jti: randomUUID() };
  expect(await issue(expired)).toBe('issued');
  await owner.query(
    `UPDATE uts.kiloclaw_access_tickets
     SET created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute'
     WHERE ticket_hash = $1`,
    [expired.hash]
  );
  expect(await consume(expired)).toBe(false);
  expect(
    (await app.query('SELECT * FROM uts.maintain_kiloclaw_access_tickets()')).rows
  ).toMatchObject([{ kind: 'kiloclaw_access_tickets', deleted: 1 }]);
  await owner.query('DELETE FROM uts.browser_sessions WHERE id = $1', [t.session]);
  expect(await consume(t)).toBe(false);
});

it('issues through a signed assertion and consumes only under the exact gateway authority', async () => {
  const t = await fixture();
  const handle = randomBytes(32).toString('base64url');
  await owner.query('UPDATE uts.browser_sessions SET handle_hash = $2 WHERE id = $1', [
    t.session,
    createHash('sha256').update(handle).digest(),
  ]);
  const config = { environment: 'development', endpoints: UTS_ENDPOINTS.development } as const;
  const issueUrl = `${config.endpoints.issuer}${UTS_KILOCLAW_ACCESS_ISSUE_PATH}`;
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const keys = new Map([['fixture', { key: publicKey, jkt: t.jkt }]]);
  const wait: Promise<unknown>[] = [];
  const context = { waitUntil: (work: Promise<unknown>) => void wait.push(work) };
  const connection = db.url('uts_app_a');
  const deps = {
    keys: async () => ({ status: 'ready' as const, keys }),
    config,
    now: Date.now,
    windows: new Map(),
  };
  async function mint(audience: string) {
    const now = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT({
      iss: 'kilo-web',
      sub: 'kilo-web',
      aud: audience,
      iat: now,
      exp: now + 60,
      jti: randomUUID(),
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'fixture' })
      .sign(privateKey);
    return issueKiloClawAccessTicket(
      new Request(issueUrl, {
        method: 'POST',
        body: new URLSearchParams({
          client_assertion: assertion,
          client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
          session_handle: handle,
          instance_id: t.instance,
          host: t.host,
        }),
      }),
      deps,
      connection,
      context
    );
  }

  expect((await mint(`${config.endpoints.issuer}/token`)).status).toBe(401);
  const issued = await mint(issueUrl);
  expect(issued.status).toBe(200);
  expect(issued.headers.get('Cache-Control')).toBe('no-store');
  const { ticket } = KiloClawAccessTicketSchema.parse(await issued.json());
  function redeem(workload: string) {
    const request = new Request(`${config.endpoints.issuer}${UTS_KILOCLAW_ACCESS_CONSUME_PATH}`, {
      method: 'POST',
      body: JSON.stringify({
        ticket,
        instance_id: t.instance,
        host: t.host,
        org: null,
        user_id: t.account,
      }),
    });
    return consumeKiloClawAccessTicket(
      request,
      config.environment,
      async (_auth, scope) => {
        expect(scope).toBe(UTS_KILOCLAW_ACCESS_CONSUME_SCOPE);
        return { status: 'verified', workload };
      },
      connection,
      context
    );
  }
  expect((await redeem('web')).status).toBe(403);
  expect((await redeem('kiloclaw')).status).toBe(204);
  expect((await redeem('kiloclaw')).status).toBe(404);
  await Promise.all(wait);
});
