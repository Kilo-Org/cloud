import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { identityStoreTickets, type IssueTicketInput } from '../../src/tickets/store';
import { insertAccount, insertDeviceSession, proofOf, randomHash, TestDatabase } from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

let db: TestDatabase;
let owner: pg.Client;
let racers: [pg.Client, pg.Client];
beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  racers = [await db.connect('uts_app_a'), await db.connect('uts_app_b')];
});
afterAll(async () => db?.drop());

it('returns exactly one ticket to two queued Drizzle writers', async () => {
  const user = await insertAccount(owner);
  const hash = randomHash();
  const {
    rows: [browser],
  } = await owner.query<{ id: string; idle_expires_at: Date }>(
    `INSERT INTO uts.browser_sessions
    (account_id, auth_time, amr, handle_hash, handle_issued_at, handle_auth_time, handle_amr,
      expires_at, idle_expires_at)
    VALUES ($1, now(), '{passkey}', $2, now(), now(), '{passkey}',
      now() + interval '20 minutes', now() + interval '20 minutes') RETURNING id, idle_expires_at`,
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
  await owner.query('BEGIN');
  await owner.query('SELECT ticket_hash FROM uts.tickets WHERE ticket_hash = $1 FOR UPDATE', [
    hash,
  ]);
  const first = identityStoreTickets(new IdentityStore(racers[0]), authorityFixture.ports).redeem(
    'development',
    hash,
    'cloud-agent-preview',
    'preview',
    '/fixture'
  );
  let second: Promise<unknown> | undefined;
  try {
    await waitForLock(pids[0]);
    second = identityStoreTickets(new IdentityStore(racers[1]), authorityFixture.ports).redeem(
      'development',
      hash,
      'cloud-agent-preview',
      'preview',
      '/fixture'
    );
    await waitForLock(pids[1]);
  } finally {
    await owner.query('ROLLBACK');
  }
  if (second === undefined) throw new Error('the second redemption did not start');
  const [one, two] = await Promise.all([first, second]);
  expect(one).toEqual({
    outcome: 'redeemed',
    accountId: user,
    grantId: browser.id,
    purpose: 'preview',
    resource: '/fixture',
    clientId: 'kilo-web',
    orgId: null,
    sourceExpiresAt: Math.floor(browser.idle_expires_at.getTime() / 1000),
  });
  expect(two).toEqual({ outcome: 'unknown' });
  const { rows: state } = await owner.query(
    `SELECT status, consumed_at IS NOT NULL AS consumed,
    denied_audited_at IS NOT NULL AS reuse_marked FROM uts.tickets WHERE ticket_hash = $1`,
    [hash]
  );
  expect(state).toEqual([{ status: 'consumed', consumed: true, reuse_marked: true }]);
  const { rows: audit } = await owner.query(
    `SELECT event_type,
    event #>> '{data,outcome}' AS outcome,
    event #>> '{data,outcomeDetail}' AS detail,
    event #>> '{data,attributes,grantId}' = $2 AS retained_parent
    FROM uts.audit_events WHERE account_id = $1 ORDER BY id`,
    [user, browser.id]
  );
  expect(audit).toEqual([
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
  ]);
});

/** The ticket store over `client`, counting the transactions it opens and the authority reads. */
function countingTickets(client: pg.Client) {
  const counts = { transactions: 0, authority: 0 };
  const identity = new IdentityStore(client);
  const store = new Proxy(identity, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (property === 'transaction') counts.transactions++;
        return value.apply(target, args);
      };
    },
  });
  const ports: AuthorityPorts = {
    orgs: async input => {
      counts.authority++;
      return authorityFixture.orgs(input);
    },
    sso: async input => {
      counts.authority++;
      return authorityFixture.sso(input);
    },
  };
  return { tickets: identityStoreTickets(store, ports), counts };
}

it('asks Web nothing and opens no transaction for a forged token naming a real grant', async () => {
  const user = await insertAccount(owner);
  const orgId = randomUUID();
  authorityFixture.member(user, orgId, 'member');
  const device = await insertDeviceSession(owner, user);
  const {
    rows: [grant],
  } = await owner.query<{ id: string }>(
    `INSERT INTO uts.refresh_grants (account_id, device_session_id, client_id, client_class,
       token_hash, dpop_jkt, allowed_scopes, org_id, idle_expires_at, expires_at)
     VALUES ($1, $2, 'kilo-cli', 'desktop', $3, $4, '{gateway:models.read}', $5,
       now() + interval '30 days', now() + interval '180 days')
     RETURNING id`,
    [user, device, randomBytes(32), randomBytes(32), orgId]
  );
  const { tickets, counts } = countingTickets(racers[0]);
  expect(
    await tickets.issue({
      environment: 'development',
      tokenHash: randomBytes(32),
      grantId: grant.id,
      clientId: 'kilo-cli',
      proof: proofOf(randomBytes(32)),
      ticketHash: randomBytes(32),
      purpose: 'stream',
      audience: 'gateway',
      resource: null,
    })
  ).toEqual({ outcome: 'invalid_grant' });
  expect(counts).toEqual({ transactions: 0, authority: 0 });
});

it('answers an unknown ticket without opening a transaction', async () => {
  const { tickets, counts } = countingTickets(racers[0]);
  expect(
    await tickets.redeem('development', randomHash(), 'cloud-agent-preview', 'preview', '/fixture')
  ).toEqual({ outcome: 'unknown' });
  expect(counts.transactions).toBe(0);
});

async function personalTicket() {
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
  return { user, hash, browserId: browser.id };
}

it('fences a personal ticket behind the subject hold lock', async () => {
  const { user, hash } = await personalTicket();
  await racers[1].query('BEGIN');
  try {
    await racers[1].query(
      `SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || $1::text, 0))`,
      [user]
    );
    await expect(
      identityStoreTickets(new IdentityStore(racers[0]), authorityFixture.ports).redeem(
        'development',
        hash,
        'cloud-agent-preview',
        'preview',
        '/fixture'
      )
    ).rejects.toMatchObject({ sqlState: '40001' });
  } finally {
    await racers[1].query('ROLLBACK');
  }
  const { rows } = await owner.query(
    'SELECT status::text FROM uts.tickets WHERE ticket_hash = $1',
    [hash]
  );
  expect(rows).toEqual([{ status: 'issued' }]);
});

it('refuses a ticket that expires while its redemption waits on the row lock', async () => {
  const { hash } = await personalTicket();
  const {
    rows: [row],
  } = await racers[0].query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  await owner.query('BEGIN');
  await owner.query('SELECT ticket_hash FROM uts.tickets WHERE ticket_hash = $1 FOR UPDATE', [
    hash,
  ]);
  const redemption = identityStoreTickets(
    new IdentityStore(racers[0]),
    authorityFixture.ports
  ).redeem('development', hash, 'cloud-agent-preview', 'preview', '/fixture');
  try {
    const deadline = performance.now() + 5000;
    for (;;) {
      const {
        rows: [waiting],
      } = await owner.query<{ waiting: boolean }>(
        'SELECT cardinality(pg_blocking_pids($1)) > 0 AS waiting',
        [row.pid]
      );
      if (waiting.waiting) break;
      if (performance.now() > deadline) throw new Error('redemption did not wait on the ticket');
    }
    // The ticket must read unexpired at the redemption's transaction-start `now()` yet be
    // expired by consume time: that gap exists only in real DB clock time, so wait on the
    // expiry condition itself rather than a guessed duration.
    await owner.query(
      `UPDATE uts.tickets SET expires_at = clock_timestamp() + interval '300 milliseconds'
       WHERE ticket_hash = $1`,
      [hash]
    );
    for (;;) {
      const {
        rows: [expired],
      } = await owner.query<{ expired: boolean }>(
        'SELECT clock_timestamp() > expires_at AS expired FROM uts.tickets WHERE ticket_hash = $1',
        [hash]
      );
      if (expired.expired) break;
      if (performance.now() > deadline) throw new Error('ticket did not expire');
    }
  } finally {
    await owner.query('COMMIT');
  }
  expect(await redemption).toEqual({ outcome: 'unknown' });
  const { rows } = await owner.query(
    'SELECT status::text FROM uts.tickets WHERE ticket_hash = $1',
    [hash]
  );
  expect(rows).toEqual([{ status: 'issued' }]);
});

async function backendPid(client: pg.Client): Promise<number> {
  const {
    rows: [row],
  } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  return row.pid;
}

async function waitForBlocked(observer: pg.Client, pid: number) {
  const deadline = performance.now() + 2000;
  for (;;) {
    const {
      rows: [row],
    } = await observer.query<{ waiting: boolean }>(
      'SELECT cardinality(pg_blocking_pids($1)) > 0 AS waiting',
      [pid]
    );
    if (row.waiting) return;
    if (performance.now() > deadline)
      throw new Error('issuance did not wait on the grant row lock');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function waitForRedemptionBlocked(
  redemption: Promise<unknown>,
  observer: pg.Client,
  racerPid: number,
  blockerPid: number
) {
  type Settled = { ok: true; value: unknown } | { ok: false; error: unknown };
  const state: { settled?: Settled } = {};
  void redemption.then(
    value => {
      state.settled = { ok: true, value };
    },
    error => {
      state.settled = { ok: false, error };
    }
  );
  const deadline = performance.now() + 2000;
  for (;;) {
    const settled = state.settled;
    if (settled !== undefined) {
      if (!settled.ok) throw settled.error;
      throw new Error(
        `redemption completed without waiting for the revocation lock: ${JSON.stringify(settled.value)}`
      );
    }
    const {
      rows: [row],
    } = await observer.query<{ waiting: boolean }>(
      'SELECT $1::int = ANY(pg_blocking_pids($2)) AS waiting',
      [blockerPid, racerPid]
    );
    if (row.waiting) return;
    if (performance.now() > deadline)
      throw new Error('redemption did not wait on the revocation row lock');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function expectTicketNotRedeemed(hash: Buffer, accountId: string) {
  const { rows: ticketsAfter } = await owner.query(
    `SELECT status::text AS status, consumed_at IS NOT NULL AS consumed
     FROM uts.tickets WHERE ticket_hash = $1`,
    [hash]
  );
  expect(ticketsAfter).toEqual([{ status: 'issued', consumed: false }]);
  const { rows: redeemedAudit } = await owner.query(
    `SELECT 1 FROM uts.audit_events
     WHERE account_id = $1 AND event_type = 'ai.kilo.uts.ticket.redeemed'`,
    [accountId]
  );
  expect(redeemedAudit).toEqual([]);
}

async function insertTicketGrant(
  accountId: string,
  options: { scopes?: string[]; orgId?: string | null } = {}
) {
  const device = await insertDeviceSession(owner, accountId);
  const tokenHash = randomHash();
  const jkt = randomBytes(32);
  const {
    rows: [grant],
  } = await owner.query<{ id: string }>(
    `INSERT INTO uts.refresh_grants (account_id, device_session_id, client_id, client_class,
       token_hash, dpop_jkt, allowed_scopes, org_id, idle_expires_at, expires_at)
     VALUES ($1, $2, 'kilo-cli', 'desktop', $3, $4, $5, $6, now() + interval '30 days',
       now() + interval '180 days')
     RETURNING id`,
    [
      accountId,
      device,
      tokenHash,
      jkt,
      options.scopes ?? ['gateway:models.read'],
      options.orgId ?? null,
    ]
  );
  return { grantId: grant.id, tokenHash, jkt };
}

async function grantTicket() {
  const user = await insertAccount(owner);
  const grant = await insertTicketGrant(user);
  const hash = randomHash();
  await owner.query(
    `INSERT INTO uts.tickets
       (ticket_hash, purpose, audience, account_id, resource, expires_at, client_id, grant_id)
     VALUES ($1, 'preview', 'cloud-agent-preview', $2, '/fixture', now() + interval '1 minute',
       'kilo-cli', $3)`,
    [hash, user, grant.grantId]
  );
  return { user, hash, grantId: grant.grantId };
}

it('blocks grant ticket redemption behind a concurrent grant revocation and then refuses', async () => {
  const { user, hash, grantId } = await grantTicket();
  const racer = racers[0];
  const tickets = identityStoreTickets(new IdentityStore(racer), authorityFixture.ports);
  const racerPid = await backendPid(racer);
  const blockerPid = await backendPid(owner);
  let redemption: Promise<unknown> | undefined;
  await owner.query('BEGIN');
  try {
    await owner.query('SELECT id FROM uts.refresh_grants WHERE id = $1 FOR NO KEY UPDATE', [
      grantId,
    ]);
    await owner.query(
      `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(),
         revoke_reason = 'sign_out' WHERE id = $1`,
      [grantId]
    );
    redemption = tickets.redeem('development', hash, 'cloud-agent-preview', 'preview', '/fixture');
    await waitForRedemptionBlocked(redemption, owner, racerPid, blockerPid);
    await owner.query('COMMIT');
  } catch (error) {
    await owner.query('ROLLBACK').catch(() => undefined);
    if (redemption !== undefined) await redemption.catch(() => undefined);
    throw error;
  }
  if (redemption === undefined) throw new Error('the redemption did not start');
  await expect(redemption).resolves.toEqual({ outcome: 'unknown' });
  await expectTicketNotRedeemed(hash, user);
});

it('blocks browser-session ticket redemption behind a concurrent session revocation and then refuses', async () => {
  const { user, hash, browserId } = await personalTicket();
  const racer = racers[0];
  const tickets = identityStoreTickets(new IdentityStore(racer), authorityFixture.ports);
  const racerPid = await backendPid(racer);
  const blockerPid = await backendPid(owner);
  let redemption: Promise<unknown> | undefined;
  await owner.query('BEGIN');
  try {
    await owner.query('SELECT id FROM uts.browser_sessions WHERE id = $1 FOR UPDATE', [browserId]);
    await owner.query(
      `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(),
         revoke_reason = 'sign_out' WHERE id = $1`,
      [browserId]
    );
    redemption = tickets.redeem('development', hash, 'cloud-agent-preview', 'preview', '/fixture');
    await waitForRedemptionBlocked(redemption, owner, racerPid, blockerPid);
    await owner.query('COMMIT');
  } catch (error) {
    await owner.query('ROLLBACK').catch(() => undefined);
    if (redemption !== undefined) await redemption.catch(() => undefined);
    throw error;
  }
  if (redemption === undefined) throw new Error('the redemption did not start');
  await expect(redemption).resolves.toEqual({ outcome: 'unknown' });
  await expectTicketNotRedeemed(hash, user);
});

it('fails retryable 55P03 when a concurrent grant revocation stalls ticket redemption', async () => {
  const { user, hash, grantId } = await grantTicket();
  const tickets = identityStoreTickets(new IdentityStore(racers[0]), authorityFixture.ports);
  await owner.query('BEGIN');
  try {
    await owner.query('SELECT id FROM uts.refresh_grants WHERE id = $1 FOR NO KEY UPDATE', [
      grantId,
    ]);
    await owner.query(
      `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(),
         revoke_reason = 'sign_out' WHERE id = $1`,
      [grantId]
    );
    await expect(
      tickets.redeem('development', hash, 'cloud-agent-preview', 'preview', '/fixture')
    ).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '55P03',
    });
  } finally {
    await owner.query('ROLLBACK');
  }
  await expectTicketNotRedeemed(hash, user);
});

it('fails retryable 55P03 when a concurrent session revocation stalls ticket redemption', async () => {
  const { user, hash, browserId } = await personalTicket();
  const tickets = identityStoreTickets(new IdentityStore(racers[0]), authorityFixture.ports);
  await owner.query('BEGIN');
  try {
    await owner.query('SELECT id FROM uts.browser_sessions WHERE id = $1 FOR UPDATE', [browserId]);
    await owner.query(
      `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(),
         revoke_reason = 'sign_out' WHERE id = $1`,
      [browserId]
    );
    await expect(
      tickets.redeem('development', hash, 'cloud-agent-preview', 'preview', '/fixture')
    ).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '55P03',
    });
  } finally {
    await owner.query('ROLLBACK');
  }
  await expectTicketNotRedeemed(hash, user);
});

it('refuses a grant ticket whose source expires while redemption waits on the grant lock', async () => {
  const { user, hash, grantId } = await grantTicket();
  const racer = racers[0];
  const tickets = identityStoreTickets(new IdentityStore(racer), authorityFixture.ports);
  const racerPid = await backendPid(racer);
  const blockerPid = await backendPid(owner);
  let redemption: Promise<unknown> | undefined;
  await owner.query('BEGIN');
  try {
    await owner.query('SELECT id FROM uts.refresh_grants WHERE id = $1 FOR NO KEY UPDATE', [
      grantId,
    ]);
    redemption = tickets.redeem('development', hash, 'cloud-agent-preview', 'preview', '/fixture');
    await waitForRedemptionBlocked(redemption, owner, racerPid, blockerPid);
    // The redemption's transaction-start `now()` still sees a live grant, but the uncommitted
    // update leaves the locked row active with an expiry that passes before the lock is released.
    // Keep the wait well below the store's 1s lock timeout so expiry, not 55P03, ends the wait.
    await owner.query(
      `UPDATE uts.refresh_grants
         SET expires_at = clock_timestamp() + interval '300 milliseconds',
             idle_expires_at = clock_timestamp() + interval '300 milliseconds'
       WHERE id = $1`,
      [grantId]
    );
    const deadline = performance.now() + 5000;
    for (;;) {
      const {
        rows: [expired],
      } = await owner.query<{ expired: boolean }>(
        `SELECT clock_timestamp() > expires_at AS expired
         FROM uts.refresh_grants WHERE id = $1`,
        [grantId]
      );
      if (expired.expired) break;
      if (performance.now() > deadline) throw new Error('grant did not expire during the wait');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await owner.query('COMMIT');
  } catch (error) {
    await owner.query('ROLLBACK').catch(() => undefined);
    if (redemption !== undefined) await redemption.catch(() => undefined);
    throw error;
  }
  if (redemption === undefined) throw new Error('the redemption did not start');
  await expect(redemption).resolves.toEqual({ outcome: 'unknown' });
  await expectTicketNotRedeemed(hash, user);
});

it('refuses a browser-session ticket whose source expires while redemption waits on the session lock', async () => {
  const { user, hash, browserId } = await personalTicket();
  const racer = racers[0];
  const tickets = identityStoreTickets(new IdentityStore(racer), authorityFixture.ports);
  const racerPid = await backendPid(racer);
  const blockerPid = await backendPid(owner);
  let redemption: Promise<unknown> | undefined;
  await owner.query('BEGIN');
  try {
    await owner.query('SELECT id FROM uts.browser_sessions WHERE id = $1 FOR UPDATE', [browserId]);
    redemption = tickets.redeem('development', hash, 'cloud-agent-preview', 'preview', '/fixture');
    await waitForRedemptionBlocked(redemption, owner, racerPid, blockerPid);
    await owner.query(
      `UPDATE uts.browser_sessions
         SET expires_at = clock_timestamp() + interval '300 milliseconds',
             idle_expires_at = clock_timestamp() + interval '300 milliseconds'
       WHERE id = $1`,
      [browserId]
    );
    const deadline = performance.now() + 5000;
    for (;;) {
      const {
        rows: [expired],
      } = await owner.query<{ expired: boolean }>(
        `SELECT clock_timestamp() > expires_at AS expired
         FROM uts.browser_sessions WHERE id = $1`,
        [browserId]
      );
      if (expired.expired) break;
      if (performance.now() > deadline) throw new Error('session did not expire during the wait');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await owner.query('COMMIT');
  } catch (error) {
    await owner.query('ROLLBACK').catch(() => undefined);
    if (redemption !== undefined) await redemption.catch(() => undefined);
    throw error;
  }
  if (redemption === undefined) throw new Error('the redemption did not start');
  await expect(redemption).resolves.toEqual({ outcome: 'unknown' });
  await expectTicketNotRedeemed(hash, user);
});

function ticketIssueInput(
  grant: { grantId: string; tokenHash: Buffer; jkt: Uint8Array },
  overrides: Partial<IssueTicketInput> = {}
): IssueTicketInput {
  return {
    environment: 'development',
    tokenHash: grant.tokenHash,
    grantId: grant.grantId,
    clientId: 'kilo-cli',
    proof: proofOf(grant.jkt),
    ticketHash: randomHash(),
    purpose: 'stream',
    audience: 'gateway',
    resource: null,
    ...overrides,
  };
}

function orgPortsAt(version: number): AuthorityPorts {
  return {
    orgs: async input => {
      const answer = await authorityFixture.orgs(input);
      return answer.outcome === 'ok' ? { ...answer, authority_version: version } : answer;
    },
    sso: authorityFixture.sso,
  };
}

it('serializes ticket issuance behind a concurrent grant revocation lock', async () => {
  const user = await insertAccount(owner);
  const grant = await insertTicketGrant(user);
  const input = ticketIssueInput(grant);
  const tickets = identityStoreTickets(new IdentityStore(racers[0]), authorityFixture.ports);
  const pid = await backendPid(racers[0]);
  await owner.query('BEGIN');
  try {
    await owner.query('SELECT id FROM uts.refresh_grants WHERE id = $1 FOR NO KEY UPDATE', [
      grant.grantId,
    ]);
    const issuance = tickets.issue(input);
    await waitForBlocked(owner, pid);
    await owner.query(
      `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(),
         revoke_reason = 'sign_out' WHERE id = $1`,
      [grant.grantId]
    );
    await owner.query('COMMIT');
    await expect(issuance).resolves.toEqual({ outcome: 'invalid_grant' });
  } catch (error) {
    await owner.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
  const { rows: ticketsAfter } = await owner.query(
    'SELECT 1 FROM uts.tickets WHERE ticket_hash = $1',
    [input.ticketHash]
  );
  expect(ticketsAfter).toEqual([]);
  const { rows: proofsAfter } = await owner.query('SELECT 1 FROM uts.dpop_proofs WHERE jti = $1', [
    input.proof.jti,
  ]);
  expect(proofsAfter).toEqual([]);
});

it('fails retryable 55P03 when a concurrent grant revocation lock stalls past the bound', async () => {
  const user = await insertAccount(owner);
  const grant = await insertTicketGrant(user);
  const input = ticketIssueInput(grant);
  const tickets = identityStoreTickets(new IdentityStore(racers[0]), authorityFixture.ports);
  await owner.query('BEGIN');
  try {
    await owner.query('SELECT id FROM uts.refresh_grants WHERE id = $1 FOR NO KEY UPDATE', [
      grant.grantId,
    ]);
    await expect(tickets.issue(input)).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '55P03',
    });
  } finally {
    await owner.query('ROLLBACK');
  }
  const { rows: ticketsAfter } = await owner.query(
    'SELECT 1 FROM uts.tickets WHERE ticket_hash = $1',
    [input.ticketHash]
  );
  expect(ticketsAfter).toEqual([]);
  const { rows: proofsAfter } = await owner.query('SELECT 1 FROM uts.dpop_proofs WHERE jti = $1', [
    input.proof.jti,
  ]);
  expect(proofsAfter).toEqual([]);
});

it('answers temporarily_unavailable during a prepared hold masking an active account and resumes with the same proof after the hold clears', async () => {
  const user = await insertAccount(owner);
  const grant = await insertTicketGrant(user);
  const input = ticketIssueInput(grant);
  const intentId = randomUUID();
  await owner.query(
    `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
       batch_digest, state, saved_status)
     VALUES ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared', 'active')`,
    [intentId, user]
  );
  await owner.query(
    `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
    [user]
  );
  const tickets = identityStoreTickets(new IdentityStore(racers[0]), authorityFixture.ports);
  await expect(tickets.issue(input)).resolves.toEqual({ outcome: 'temporarily_unavailable' });

  const { rows: withheld } = await owner.query<{ tickets: number; proofs: number }>(
    `SELECT
       (SELECT count(*)::int FROM uts.tickets WHERE ticket_hash = $1) AS tickets,
       (SELECT count(*)::int FROM uts.dpop_proofs WHERE jti = $2) AS proofs`,
    [input.ticketHash, input.proof.jti]
  );
  expect(withheld).toEqual([{ tickets: 0, proofs: 0 }]);

  await owner.query(
    `UPDATE uts.authority_holds SET state = 'aborted', resolved_at = now() WHERE intent_id = $1`,
    [intentId]
  );
  await owner.query(`UPDATE uts.accounts SET status = 'active', blocked_at = NULL WHERE id = $1`, [
    user,
  ]);
  await expect(tickets.issue(input)).resolves.toMatchObject({ outcome: 'issued' });
});

it('keeps a prepared hold that began blocked terminal for ticket issuance', async () => {
  const user = await insertAccount(owner);
  const grant = await insertTicketGrant(user);
  const input = ticketIssueInput(grant);
  const intentId = randomUUID();
  await owner.query(
    `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
       batch_digest, state, saved_status)
     VALUES ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared', 'blocked')`,
    [intentId, user]
  );
  await owner.query(
    `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
    [user]
  );
  const tickets = identityStoreTickets(new IdentityStore(racers[0]), authorityFixture.ports);
  await expect(tickets.issue(input)).resolves.toEqual({ outcome: 'invalid_grant' });
  const { rows: withheld } = await owner.query<{ tickets: number; proofs: number }>(
    `SELECT
       (SELECT count(*)::int FROM uts.tickets WHERE ticket_hash = $1) AS tickets,
       (SELECT count(*)::int FROM uts.dpop_proofs WHERE jti = $2) AS proofs`,
    [input.ticketHash, input.proof.jti]
  );
  expect(withheld).toEqual([{ tickets: 0, proofs: 0 }]);
});

it('fences ticket issuance on a newer subject operation before consuming proof or writing a ticket', async () => {
  const user = await insertAccount(owner);
  const orgId = randomUUID();
  authorityFixture.member(user, orgId, 'member');
  const grant = await insertTicketGrant(user, { orgId });
  const input = ticketIssueInput(grant);
  await owner.query(
    `INSERT INTO uts.subject_operations
       (operation_id, operation, target, source_version, feed_entries, created_at, expires_at)
     VALUES ($1, 'membership_sync', $2, 8, '[]'::jsonb, now(), now() + interval '7 days')`,
    [randomUUID(), user]
  );
  const tickets = identityStoreTickets(new IdentityStore(racers[0]), orgPortsAt(7));
  await expect(tickets.issue(input)).rejects.toMatchObject({
    name: 'IdentityStoreError',
    failure: 'retryable',
    sqlState: '40001',
  });
  const { rows: withheld } = await owner.query<{ tickets: number; proofs: number }>(
    `SELECT
       (SELECT count(*)::int FROM uts.tickets WHERE ticket_hash = $1) AS tickets,
       (SELECT count(*)::int FROM uts.dpop_proofs WHERE jti = $2) AS proofs`,
    [input.ticketHash, input.proof.jti]
  );
  expect(withheld).toEqual([{ tickets: 0, proofs: 0 }]);
});
