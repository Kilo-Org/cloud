import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { tokenKid, type UtsOrgsListRequest } from '@kilocode/uts-contracts';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createBotKey, createPat } from '../../src/account/credential-writes';
import { type AccountStore, identityStoreAccount } from '../../src/account/store';
import { IdentityStore } from '../../src/db/client';
import { lookupBotKey, lookupPat } from '../../src/db/lookups';
import { INFERENCE_TARGET, SANDBOX_V1_PAT_TARGET } from '../../src/pat/http';
import { createSecret, lastFour } from '../../src/pat/format';
import { hexOfHash } from '../pat-format-support';
import {
  TestDatabase,
  auditEvent,
  insertAccount,
  insertAudit,
  insertGatePass,
  sqlStateOf,
} from './harness';
import { AuthorityFixture, type OrgRole } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

/**
 * The account functions (migration 0005) through the Worker's own statements
 * (`src/account/store.ts`), run as the app login. Fixtures that sign-in, passkey and membership
 * slices write (accounts, sessions, grants, step-ups, memberships, email codes) are inserted as the
 * owner.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let patLogin: pg.Client;
/** The `kid` revocation write's capability login (0048), as `IDENTITY_STORE_OPERATOR` serves. */
let operator: pg.Client;
let account: AccountStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  patLogin = await db.connect('uts_pat_a');
  operator = await db.connect('uts_kid_revoker_a');
  account = identityStoreAccount(new IdentityStore(app), {
    orgs: authorityFixture.orgs,
    sso: authorityFixture.sso,
  });
});
afterAll(() => db.drop());

const environment = 'development';
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const reference = (hash: Buffer) => hash.toString('base64url').slice(0, 8);

/** A second app connection's statement store, for the tests that run two statements at once. */
async function secondConnection() {
  const client = await db.connect('uts_app_b');
  const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  return {
    client,
    pid,
    account: identityStoreAccount(new IdentityStore(client), {
      orgs: authorityFixture.orgs,
      sso: authorityFixture.sso,
    }),
  };
}

/**
 * Waits until the session `pid` waits for a lock, so the test knows the statement it started
 * there is blocked rather than finished or not yet sent. `pg_locks` is readable by every role.
 */
async function waitUntilBlocked(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await owner.query<{ waiting: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted) AS waiting',
      [pid]
    );
    if (result.rows[0].waiting) return;
    await sleep(20);
  }
  throw new Error(`session ${pid} never waited for a lock`);
}

type Session = {
  accountId: string;
  grantId: string;
  deviceSessionId: string;
  orgId: string | null;
  kid: string;
};
/**
 * What an account statement takes from the token: its subject, the session its `sid` names, and
 * the `kid` that signed it.
 */
type Caller = Pick<Session, 'accountId' | 'grantId' | 'orgId' | 'kid'>;

/** The signing key every fixture token carries unless its test revokes one of its own. */
const TOKEN_KID = tokenKid(3, 'A'.repeat(43));

/** A caller with the session ids a gate pass fixture must name exactly one of. */
type PassHolder = Caller & {
  browserSessionId?: string | null;
  deviceSessionId?: string | null;
};

/** A first-party grant whose device session signed in `minutesAgo` minutes ago with `amr`. */
async function session(
  options: { minutesAgo?: number; amr?: string[]; accountId?: string; kid?: string } = {}
): Promise<Session> {
  const accountId = options.accountId ?? (await insertAccount(owner));
  const device = await owner.query<{ id: string }>(
    `INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
     VALUES ($1, 'desktop', 'test device', 'linux', now() - make_interval(mins => $2), $3)
     RETURNING id`,
    [accountId, options.minutesAgo ?? 1, options.amr ?? ['passkey']]
  );
  const grant = await owner.query<{ id: string }>(
    `INSERT INTO uts.refresh_grants (account_id, device_session_id, client_id, client_class,
       token_hash, dpop_jkt, allowed_scopes, idle_expires_at, expires_at)
     VALUES ($1, $2, 'kilo-cli', 'desktop', $3, $4, '{uts:pats.manage}', now() + interval '30 days',
       now() + interval '180 days')
     RETURNING id`,
    [accountId, device.rows[0].id, randomBytes(32), randomBytes(32)]
  );
  return {
    accountId,
    grantId: grant.rows[0].id,
    deviceSessionId: device.rows[0].id,
    orgId: null,
    kid: options.kid ?? TOKEN_KID,
  };
}

async function membership(
  orgId: string,
  accountId: string,
  role: OrgRole,
  enforcement?: Parameters<AuthorityFixture['policy']>[1]
) {
  authorityFixture.member(accountId, orgId, role);
  if (enforcement !== undefined) {
    authorityFixture.policy(orgId, enforcement);
  }
}

function patInput(
  holder: Caller,
  overrides: Partial<Parameters<AccountStore['createPat']>[0]> = {}
) {
  const token = createSecret('pat');
  return {
    token,
    input: {
      environment,
      accountId: holder.accountId,
      grantId: holder.grantId,
      kid: holder.kid,
      name: 'ci deploy',
      tokenHash: sha256(token),
      lastFour: lastFour(token),
      scope: 'uts:probe.read',
      orgId: null,
      lifetimeDays: 90,
      ...overrides,
    } as const,
  };
}

async function createdPat(holder: Caller, overrides: Parameters<typeof patInput>[1] = {}) {
  const { token, input } = patInput(holder, overrides);
  const result = await account.createPat(input);
  if (result.outcome !== 'created') throw new Error(`expected created, got ${result.outcome}`);
  return { token, id: result.id, result };
}

/**
 * `count` PATs of `holder`: live for a day and created 2 hours ago (outside the hourly create
 * count), created 2 days ago and expired a day ago, or live and created just now (`recent`).
 */
async function insertPats(holder: PassHolder, count: number, state: 'live' | 'expired' | 'recent') {
  await owner.query(
    `WITH passes AS (
       INSERT INTO uts.gate_passes (account_id, device_session_id, browser_session_id, tier, action,
         satisfied_by, expires_at, status, consumed_at)
       SELECT $1, $2, $5, 'b', 'pat_create', '{recent_sign_in}', now() + interval '10 minutes',
         'consumed', now()
       FROM generate_series(1, $3::integer)
       RETURNING id
     )
     INSERT INTO uts.personal_access_tokens (account_id, name, token_hash, last_four, audience,
       scope, gate_pass_id, created_at, expires_at)
     SELECT $1, 'bulk', sha256(convert_to(id::text, 'UTF8')), 'abcd', 'uts', 'uts:probe.read', id,
       now() - CASE $4::text WHEN 'live' THEN interval '2 hours' WHEN 'recent' THEN interval '0'
         ELSE interval '2 days' END,
       now() + CASE WHEN $4::text = 'expired' THEN interval '-1 day' ELSE interval '1 day' END
     FROM passes`,
    [
      holder.accountId,
      holder.deviceSessionId ?? null,
      count,
      state,
      holder.browserSessionId ?? null,
    ]
  );
}

const AuditRowSchema = z.object({ event_type: z.string(), event: z.unknown() });

async function auditRows(accountId: string) {
  const result = await owner.query(
    'SELECT event_type, event FROM uts.audit_events WHERE account_id = $1 ORDER BY id',
    [accountId]
  );
  return result.rows.map(row => {
    const parsed = AuditRowSchema.parse(row);
    return { type: parsed.event_type, event: AuditEventSchema.parse(parsed.event) };
  });
}

async function eventsText(): Promise<string> {
  const result = await owner.query<{ text: string }>(
    `SELECT coalesce(string_agg(event::text, ' '), '') AS text FROM uts.audit_events`
  );
  return result.rows[0].text;
}

describe('PAT create', () => {
  it('creates a PAT after a recent sign-in, with its consumed pass, notice and audit row', async () => {
    const holder = await session();
    const { token, id, result } = await createdPat(holder);
    expect(result.expiresAt.getTime() - result.createdAt.getTime()).toBe(90 * 86_400_000);

    const stored = await owner.query(
      `SELECT pat.token_hash, pat.last_four, pat.audience, pat.scope, pass.tier, pass.action,
              pass.status, pass.satisfied_by::text[] AS satisfied_by, pass.device_session_id
       FROM uts.personal_access_tokens AS pat JOIN uts.gate_passes AS pass ON pass.id = pat.gate_pass_id
       WHERE pat.id = $1`,
      [id]
    );
    expect(stored.rows).toEqual([
      {
        token_hash: sha256(token),
        last_four: token.slice(-4),
        audience: 'uts',
        scope: 'uts:probe.read',
        tier: 'b',
        action: 'pat_create',
        status: 'consumed',
        satisfied_by: ['recent_sign_in'],
        device_session_id: holder.deviceSessionId,
      },
    ]);
    const notices = await owner.query(
      `SELECT notice.kind, notice.details, audit.event_type
       FROM uts.notices AS notice JOIN uts.audit_events AS audit ON audit.event_id = notice.audit_event_id
       WHERE notice.account_id = $1`,
      [holder.accountId]
    );
    expect(notices.rows).toEqual([
      {
        kind: 'credential_created',
        details: { credential: 'pat', patId: id, scope: 'uts:probe.read' },
        event_type: 'ai.kilo.uts.pat.created',
      },
    ]);
    const [audit] = await auditRows(holder.accountId);
    expect(audit.event.data).toMatchObject({
      classUid: 6003,
      activityId: 1,
      outcome: 'success',
      actor: { kind: 'user', id: holder.accountId },
      attributes: {
        patId: id,
        patRef: reference(sha256(token)),
        audience: 'uts',
        scope: 'uts:probe.read',
        lifetimeDays: 90,
        grantId: holder.grantId,
        clientId: 'kilo-cli',
        gateChecks: ['recent_sign_in'],
      },
    });

    const text = await eventsText();
    expect(text).not.toContain(token);
    expect(text).not.toContain(hexOfHash(sha256(token)));
    expect(text).not.toContain(sha256(token).toString('base64url'));
    expect(text).not.toContain('ci deploy');
  });

  it('creates a PAT for the Kilo API profile scope under the kilo-api audience', async () => {
    const holder = await session();
    const { token } = await createdPat(holder, { scope: 'kilo-api:profile.read' });
    expect(await lookupPat(new IdentityStore(patLogin), sha256(token))).toMatchObject({
      audience: 'kilo-api',
      scope: 'kilo-api:profile.read',
    });
  });

  it('is found by its hash through the PAT login', async () => {
    const holder = await session();
    const { token, id } = await createdPat(holder);
    expect(await lookupPat(new IdentityStore(patLogin), sha256(token))).toMatchObject({
      pat_id: id,
      account_id: holder.accountId,
      audience: 'uts',
      scope: 'uts:probe.read',
    });
  });

  it('passes with a passkey step-up of the same session when the sign-in is older', async () => {
    const holder = await session({ minutesAgo: 60 });
    const passkey = await owner.query<{ id: string }>(
      `INSERT INTO uts.passkey_credentials (account_id, credential_id, public_key, backup_eligible,
         backed_up, rp_id, name, added_at, user_handle, gate_pass_id)
       VALUES ($1, $2, $3, false, false, 'app.kilo.ai', 'laptop', now() - interval '30 days', $4, $5)
       RETURNING id`,
      [
        holder.accountId,
        randomBytes(32),
        randomBytes(32),
        randomBytes(32),
        await insertGatePass(owner, holder.accountId, 'passkey_add'),
      ]
    );
    await owner.query(
      `INSERT INTO uts.step_ups (account_id, device_session_id, purpose, passkey_credential_id, expires_at)
       VALUES ($1, $2, 'gate', $3, now() + interval '10 minutes')`,
      [holder.accountId, holder.deviceSessionId, passkey.rows[0].id]
    );
    const { id } = await createdPat(holder);
    const pass = await owner.query(
      `SELECT pass.satisfied_by::text[] AS satisfied_by FROM uts.gate_passes AS pass
       JOIN uts.personal_access_tokens AS pat ON pat.gate_pass_id = pass.id WHERE pat.id = $1`,
      [id]
    );
    expect(pass.rows).toEqual([{ satisfied_by: ['passkey'] }]);
  });

  it('refuses without a sign-in or step-up in 10 minutes, with one denied row per minute', async () => {
    const holder = await session({ minutesAgo: 11 });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await account.createPat(patInput(holder).input)).outcome).toBe('gate_required');
    }
    const pats = await owner.query(
      'SELECT 1 FROM uts.personal_access_tokens WHERE account_id = $1',
      [holder.accountId]
    );
    expect(pats.rowCount).toBe(0);
    const rows = await auditRows(holder.accountId);
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.gate.refused']);
    expect(rows[0].event.data).toMatchObject({
      classUid: 3001,
      outcome: 'denied',
      outcomeDetail: 'fresh sign-in required',
      attributes: {
        action: 'pat_create',
        tier: 'b',
        grantId: holder.grantId,
        clientId: 'kilo-cli',
      },
    });
  });

  it('refuses a revoked grant, another account, and a blocked account', async () => {
    const holder = await session();
    const other = await session();
    expect(
      (await account.createPat(patInput({ ...holder, grantId: other.grantId }).input)).outcome
    ).toBe('invalid_session');
    await owner.query(
      `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
       WHERE id = $1`,
      [other.grantId]
    );
    expect((await account.createPat(patInput(other).input)).outcome).toBe('invalid_session');
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [holder.accountId]
    );
    expect((await account.createPat(patInput(holder).input)).outcome).toBe('invalid_session');
  });

  it('binds a PAT to an organization only from the web BFF', async () => {
    const cli = await session();
    const orgId = randomUUID();
    await membership(orgId, cli.accountId, 'admin');
    // A CLI token that names an organization cannot bind one: the BFF holds the membership check.
    expect((await account.createPat(patInput(cli, { orgId }).input)).outcome).toBe('org_denied');
    // The BFF binds the organization its session acts in, with no membership row in UTS at all.
    const web = await webSession({ accountId: cli.accountId });
    const { id } = await createdPat(web, { orgId });
    const row = await owner.query('SELECT org_id FROM uts.personal_access_tokens WHERE id = $1', [
      id,
    ]);
    expect(row.rows).toEqual([{ org_id: orgId }]);
  });

  it('keeps an account at 100 live PATs; revoked and expired ones do not count', async () => {
    const holder = await session();
    await insertPats(holder, 100, 'live');
    await insertPats(holder, 1, 'expired');
    expect((await account.createPat(patInput(holder).input)).outcome).toBe('limit_reached');
    await owner.query(
      `UPDATE uts.personal_access_tokens SET status = 'revoked', revoked_at = now(),
         revoke_reason = 'user_revoke'
       WHERE id = (SELECT id FROM uts.personal_access_tokens
                   WHERE account_id = $1 AND expires_at > now() LIMIT 1)`,
      [holder.accountId]
    );
    expect((await account.createPat(patInput(holder).input)).outcome).toBe('created');
  });

  it('serializes the final PAT slot between two connections', async () => {
    const holder = await session();
    await insertPats(holder, 99, 'live');
    const first = await db.connect('uts_app_a');
    const second = await secondConnection();
    const { result } = await new IdentityStore(first).transaction(async tx => {
      expect((await createPat(tx, patInput(holder).input, null)).outcome).toBe('created');
      const contender = second.account.createPat(patInput(holder).input);
      await waitUntilBlocked(second.pid);
      return { result: contender };
    });
    expect((await result).outcome).toBe('limit_reached');
    const { rows } = await owner.query<{ count: number }>(
      'SELECT count(*)::int FROM uts.personal_access_tokens WHERE account_id = $1 AND status = $2',
      [holder.accountId, 'active']
    );
    expect(rows[0]?.count).toBe(100);
  });

  it('rolls back a direct revocation without its audit and feed effects', async () => {
    const holder = await session();
    const { result, token } = await createdPat(holder);
    const failure = await sqlStateOf(() =>
      app.query(
        `UPDATE uts.personal_access_tokens
       SET status = 'revoked', revoked_at = now(), revoke_reason = 'user_revoke'
       WHERE id = $1 AND account_id = $2`,
        [result.id, holder.accountId]
      )
    );
    expect(failure).toBe('23514');
    expect(await lookupPat(new IdentityStore(patLogin), sha256(token))).not.toBeNull();
    const { rows } = await owner.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM uts.revocations WHERE kind = 'pat' AND subject_id = $1)`,
      [result.id]
    );
    expect(rows[0]?.exists).toBe(false);
  });

  it('lets an account create 20 PATs an hour; revoked and expired ones count', async () => {
    const holder = await session();
    await insertPats(holder, 19, 'recent');
    await owner.query(
      `UPDATE uts.personal_access_tokens SET status = 'revoked', revoked_at = now(),
         revoke_reason = 'user_revoke'
       WHERE id = (SELECT id FROM uts.personal_access_tokens WHERE account_id = $1 LIMIT 1)`,
      [holder.accountId]
    );
    expect((await account.createPat(patInput(holder).input)).outcome).toBe('created');
    expect((await account.createPat(patInput(holder).input)).outcome).toBe('rate_limited');
    await owner.query(
      `UPDATE uts.personal_access_tokens SET created_at = now() - interval '61 minutes'
       WHERE id = (SELECT id FROM uts.personal_access_tokens WHERE account_id = $1 LIMIT 1)`,
      [holder.accountId]
    );
    expect((await account.createPat(patInput(holder).input)).outcome).toBe('created');
  });

  it('allows 1 to 365 days and refuses any other lifetime', async () => {
    const holder = await session();
    const { result } = await createdPat(holder, { lifetimeDays: 365 });
    expect(result.expiresAt.getTime() - result.createdAt.getTime()).toBe(365 * 86_400_000);
    for (const lifetimeDays of [0, 366]) {
      await expect(
        account.createPat(patInput(holder, { lifetimeDays }).input)
      ).rejects.toMatchObject({ failure: 'permanent', sqlState: '22023' });
    }
  });
});

describe('PAT list and revoke', () => {
  it('lists live PATs newest first, and an empty list for an account without one', async () => {
    const holder = await session();
    expect(await account.listPats(holder)).toEqual({ outcome: 'listed', pats: [] });
    const first = await createdPat(holder, { name: 'first' });
    const second = await createdPat(holder, { name: 'second' });
    await account.revokePat({ environment, ...holder, patId: first.id });
    const listed = await account.listPats(holder);
    expect(listed).toEqual({
      outcome: 'listed',
      pats: [
        {
          id: second.id,
          name: 'second',
          audience: 'uts',
          scope: 'uts:probe.read',
          scopes: ['uts:probe.read'],
          org: null,
          sso_org: null,
          last_four: second.token.slice(-4),
          created_at: second.result.createdAt.toISOString(),
          expires_at: second.result.expiresAt.toISOString(),
          last_used_at: null,
        },
      ],
    });
    expect(await account.listPats({ ...holder, grantId: randomUUID() })).toEqual({
      outcome: 'invalid_session',
    });
  });

  it('lists and revokes only its own organization’s PATs for an org-bound caller', async () => {
    const holder = await webSession();
    const orgId = randomUUID();
    await membership(orgId, holder.accountId, 'member');
    const personal = await createdPat(holder);
    const bound = await createdPat(holder, { orgId });
    const orgBound = { ...holder, orgId };
    const listed = await account.listPats(orgBound);
    expect(
      listed.outcome === 'listed' ? listed.pats.map(pat => [pat.id, pat.org]) : listed
    ).toEqual([[bound.id, orgId]]);
    expect(await account.revokePat({ environment, ...orgBound, patId: personal.id })).toEqual({
      outcome: 'not_found',
      feedEntries: [],
    });
    expect((await account.revokePat({ environment, ...orgBound, patId: bound.id })).outcome).toBe(
      'revoked'
    );
  });

  it('revokes once, with a 15-minute feed entry returned and stored, an audit row, and the lookup stops', async () => {
    const holder = await session();
    const { token, id } = await createdPat(holder);
    const revoked = await account.revokePat({ environment, ...holder, patId: id });
    expect(revoked).toEqual({
      outcome: 'revoked',
      feedEntries: [expect.objectContaining({ kind: 'pat', id, revokedBefore: null })],
    });
    const [entry] = revoked.feedEntries;
    expect(entry.expiresAt - entry.revokedAt).toBe(15 * 60_000);
    // A retry, as after a 503 that no feed object confirmed, gets the same live entry to publish.
    expect(await account.revokePat({ environment, ...holder, patId: id })).toEqual({
      outcome: 'already_revoked',
      feedEntries: [entry],
    });
    expect(await lookupPat(new IdentityStore(patLogin), sha256(token))).toBeNull();
    const feed = await owner.query(
      `SELECT kind, feed_expires_at - revoked_at AS ttl FROM uts.revocations WHERE subject_id = $1`,
      [id]
    );
    expect(feed.rows).toEqual([{ kind: 'pat', ttl: expect.objectContaining({ minutes: 15 }) }]);
    const rows = await auditRows(holder.accountId);
    expect(rows.at(-1)).toMatchObject({
      type: 'ai.kilo.uts.pat.revoked',
      event: {
        data: {
          activityId: 4,
          attributes: { patId: id, patRef: reference(sha256(token)), reason: 'user_revoke' },
        },
      },
    });
    expect(await eventsText()).not.toContain(token);
  });

  it('finds no PAT of another account, and refuses a caller whose session ended', async () => {
    const holder = await session();
    const other = await session();
    const { id } = await createdPat(holder);
    expect(await account.revokePat({ environment, ...other, patId: id })).toEqual({
      outcome: 'not_found',
      feedEntries: [],
    });
    expect(
      await account.revokePat({ environment, ...holder, grantId: other.grantId, patId: id })
    ).toEqual({ outcome: 'invalid_session', feedEntries: [] });
  });
});

/** An organization's two people, an admin and a member, each signed in to the web BFF a minute ago. */
async function organization() {
  const orgId = randomUUID();
  const admin = await webSession();
  const member = await webSession();
  await membership(orgId, admin.accountId, 'admin');
  await membership(orgId, member.accountId, 'member');
  return { orgId, admin, member };
}

function botKeyInput(holder: Caller, orgId: string) {
  const token = createSecret('bot_key');
  return {
    token,
    input: {
      environment,
      accountId: holder.accountId,
      grantId: holder.grantId,
      kid: holder.kid,
      orgId,
      name: 'deploy bot',
      tokenHash: sha256(token),
      lastFour: lastFour(token),
      scope: 'uts:probe.read',
      lifetimeDays: 90,
    } as const,
  };
}

async function createdBotKey(holder: Caller, orgId: string) {
  const { token, input } = botKeyInput(holder, orgId);
  const result = await account.createBotKey(input);
  if (result.outcome !== 'created') throw new Error(`expected created, got ${result.outcome}`);
  return { token, id: result.id };
}

/** `count` bot keys of `orgId`, created by `holder`, active or flagged `flaggedDaysAgo` days ago. */
async function insertBotKeys(
  holder: PassHolder,
  orgId: string,
  count: number,
  flaggedDaysAgo: number | null = null,
  createdDaysAgo = 10
) {
  await owner.query(
    `WITH passes AS (
       INSERT INTO uts.gate_passes (account_id, device_session_id, browser_session_id, tier, action,
         satisfied_by, expires_at, status, consumed_at)
       SELECT $1, $2, $7, 'b', 'bot_key_create', '{recent_sign_in}', now() + interval '10 minutes',
         'consumed', now()
       FROM generate_series(1, $4::integer)
       RETURNING id
     )
     INSERT INTO uts.org_bot_keys (org_id, created_by, name, token_hash, last_four, audience, scope,
       gate_pass_id, created_at, expires_at, status, flagged_at)
     SELECT $3, $1, 'bulk', sha256(convert_to(id::text, 'UTF8')), 'wxyz', 'uts', 'uts:probe.read',
       id, now() - make_interval(days => $6::integer), now() + interval '30 days',
       CASE WHEN $5::integer IS NULL THEN 'active' ELSE 'flagged' END::uts.bot_key_status,
       now() - make_interval(days => $5::integer)
     FROM passes`,
    [
      holder.accountId,
      holder.deviceSessionId ?? null,
      orgId,
      count,
      flaggedDaysAgo,
      createdDaysAgo,
      holder.browserSessionId ?? null,
    ]
  );
}

describe('org bot keys', () => {
  it.each(['owner', 'admin', 'member', 'billing_manager'] as const)(
    'lists bot keys only for organization managers: %s',
    async role => {
      const orgId = randomUUID();
      const caller = await webSession();
      await membership(orgId, caller.accountId, role);
      const result = await account.listBotKeys({ ...caller, orgId });
      expect(result.outcome).toBe(
        role === 'owner' || role === 'admin' ? 'listed' : 'not_org_admin'
      );
    }
  );

  it('lets only the web BFF create one, as an owner or admin, after a tier B gate', async () => {
    const { orgId, admin, member } = await organization();
    // A member's own BFF session is not enough: Web's live list must name them an owner or admin.
    expect((await account.createBotKey(botKeyInput(member, orgId).input)).outcome).toBe(
      'not_org_admin'
    );
    // A CLI token that names an organization is refused before any store statement.
    const cli = await session({ accountId: admin.accountId });
    expect((await account.createBotKey(botKeyInput(cli, orgId).input)).outcome).toBe(
      'not_org_admin'
    );
    const stale = await webSession({ accountId: admin.accountId, minutesAgo: 30 });
    expect((await account.createBotKey(botKeyInput(stale, orgId).input)).outcome).toBe(
      'gate_required'
    );
    const { token, id } = await createdBotKey(admin, orgId);
    const stored = await owner.query(
      `SELECT bot_key.org_id, bot_key.created_by, bot_key.status, pass.action, pass.status AS pass_status
       FROM uts.org_bot_keys AS bot_key JOIN uts.gate_passes AS pass ON pass.id = bot_key.gate_pass_id
       WHERE bot_key.id = $1`,
      [id]
    );
    expect(stored.rows).toEqual([
      {
        org_id: orgId,
        created_by: admin.accountId,
        status: 'active',
        action: 'bot_key_create',
        pass_status: 'consumed',
      },
    ]);
    expect(await lookupBotKey(new IdentityStore(patLogin), sha256(token))).toMatchObject({
      bot_key_id: id,
      org_id: orgId,
      status: 'active',
    });
    const rows = await auditRows(admin.accountId);
    expect(rows.map(row => row.type)).toEqual([
      'ai.kilo.uts.gate.refused',
      'ai.kilo.uts.bot_key.created',
    ]);
    expect(rows[1].event.data.attributes).toMatchObject({
      botKeyId: id,
      botKeyRef: reference(sha256(token)),
      org: orgId,
    });
    expect(await eventsText()).not.toContain(token);
  });

  it('refuses a bot key whose bot user is not an active organization member', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    expect(
      (await account.createBotKey({ ...botKeyInput(admin, orgId).input, botUserId })).outcome
    ).toBe('bot_user_not_found');
    authorityFixture.member(botUserId, orgId, 'member');
    expect(
      (await account.createBotKey({ ...botKeyInput(admin, orgId).input, botUserId })).outcome
    ).toBe('created');
  });

  it('checks session, SSO policy and the Tier B gate before a missing bot user', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    const request = (holder: Caller) => ({
      ...botKeyInput(holder, orgId).input,
      botUserId,
    });
    await owner.query(
      `UPDATE uts.browser_sessions
       SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
       WHERE id = $1`,
      [admin.browserSessionId]
    );
    expect((await account.createBotKey(request(admin))).outcome).toBe('invalid_session');
    const stale = await webSession({ accountId: admin.accountId, minutesAgo: 30 });
    expect((await account.createBotKey(request(stale))).outcome).toBe('gate_required');
    authorityFixture.connection(orgId, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `workos_${randomUUID()}`,
    });
    authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
    authorityFixture.policy(orgId, 'required');
    const fresh = await webSession({ accountId: admin.accountId });
    expect((await account.createBotKey(request(fresh))).outcome).toBe('org_sso_required');
  });

  it('keeps a bot-user membership lookup outage retryable', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    const unavailable = identityStoreAccount(new IdentityStore(app), {
      orgs: async input =>
        input.appUserId === botUserId
          ? { outcome: 'retry' as const }
          : await authorityFixture.orgs(input),
      sso: authorityFixture.sso,
    });
    expect(
      (await unavailable.createBotKey({ ...botKeyInput(admin, orgId).input, botUserId })).outcome
    ).toBe('unavailable');
  });

  it('refuses an OIDC policy whose bot user is not an active organization member', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    expect(
      await account.createOidcPolicy({
        environment,
        ...admin,
        orgId,
        botUserId,
        name: 'ci',
        issuer: 'https://issuer.example',
        subjectPattern: 'repo:example',
      })
    ).toEqual({ outcome: 'bot_user_not_found' });
  });

  it('requires Tier B step-up to create an OIDC policy and audits the refusal', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    authorityFixture.member(botUserId, orgId, 'member');
    const stale = await webSession({ accountId: admin.accountId, minutesAgo: 30 });
    const result = await account.createOidcPolicy({
      environment,
      ...stale,
      orgId,
      botUserId,
      name: 'ci',
      issuer: 'https://issuer.example',
      subjectPattern: 'repo:acme/app',
    });
    expect(result).toEqual({ outcome: 'gate_required' });
    const stored = await owner.query(
      'SELECT 1 FROM uts.oidc_trust_policies WHERE org_id = $1 AND bot_user_id = $2',
      [orgId, botUserId]
    );
    expect(stored.rowCount).toBe(0);
    const rows = await auditRows(stale.accountId);
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.gate.refused']);
    expect(rows[0].event.data).toMatchObject({
      classUid: 3001,
      outcome: 'denied',
      attributes: {
        action: 'oidc_policy_create',
        tier: 'b',
        sessionId: stale.browserSessionId,
        clientId: 'kilo-web',
      },
    });
  });

  it('creates and revokes an OIDC policy with its Tier B pass, audit evidence and feed entry', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    authorityFixture.member(botUserId, orgId, 'member');
    const created = await account.createOidcPolicy({
      environment,
      ...admin,
      orgId,
      botUserId,
      name: 'ci',
      issuer: 'https://issuer.example',
      subjectPattern: 'repo:acme/app',
    });
    if (created.outcome !== 'created') throw new Error(`expected created, got ${created.outcome}`);
    const policyId = created.policy.id;
    const stored = await owner.query(
      `SELECT policy.gate_pass_id, pass.action, pass.status, pass.satisfied_by::text[]
       FROM uts.oidc_trust_policies AS policy
       JOIN uts.gate_passes AS pass ON pass.id = policy.gate_pass_id
       WHERE policy.id = $1`,
      [policyId]
    );
    expect(stored.rows).toEqual([
      {
        gate_pass_id: expect.any(String),
        action: 'oidc_policy_create',
        status: 'consumed',
        satisfied_by: ['recent_sign_in'],
      },
    ]);
    const gatePassId = stored.rows[0].gate_pass_id as string;
    const beforeRevoke = await auditRows(admin.accountId);
    expect(beforeRevoke.map(row => row.type)).toEqual(['ai.kilo.uts.oidc_policy.created']);
    expect(beforeRevoke[0].event.data.attributes).toMatchObject({
      policyId,
      gatePassId,
      org: orgId,
      botUserId,
      clientId: 'kilo-web',
      gateChecks: ['recent_sign_in'],
    });

    expect(await account.revokeOidcPolicy({ environment, ...admin, orgId, policyId })).toBe(
      'revoked'
    );
    const revoked = await owner.query(
      `SELECT status, revoked_by, revoked_at IS NOT NULL AS revoked,
              (SELECT feed_expires_at - revoked_at FROM uts.revocations
               WHERE kind = 'grant' AND subject_id = $2) AS ttl
       FROM uts.oidc_trust_policies WHERE id = $1`,
      [policyId, policyId]
    );
    expect(revoked.rows).toEqual([
      {
        status: 'revoked',
        revoked_by: admin.accountId,
        revoked: true,
        ttl: expect.objectContaining({ minutes: 20 }),
      },
    ]);
    const afterRevoke = await auditRows(admin.accountId);
    expect(afterRevoke.at(-1)).toMatchObject({
      type: 'ai.kilo.uts.oidc_policy.revoked',
      event: { data: { attributes: { policyId, org: orgId, clientId: 'kilo-web' } } },
    });
  });

  it('checks its organization by id, so a list longer than the answer cap never truncates it', async () => {
    const { orgId, admin } = await organization();
    const asks: UtsOrgsListRequest[] = [];
    const directory = authorityFixture.orgs;
    const recording = identityStoreAccount(new IdentityStore(app), {
      orgs: async input => {
        asks.push(input);
        return await directory(input);
      },
      sso: authorityFixture.sso,
    });
    expect((await recording.createBotKey(botKeyInput(admin, orgId).input)).outcome).toBe('created');
    expect(asks).toEqual([{ appUserId: admin.accountId, appOrganizationId: orgId }]);
  });

  it('keeps an organization at 100 live keys; a key flagged within 7 days counts, an older one not', async () => {
    const { orgId, admin } = await organization();
    await insertBotKeys(admin, orgId, 98);
    await insertBotKeys(admin, orgId, 1, 2);
    await insertBotKeys(admin, orgId, 1, 8);
    expect((await account.createBotKey(botKeyInput(admin, orgId).input)).outcome).toBe('created');
    expect((await account.createBotKey(botKeyInput(admin, orgId).input)).outcome).toBe(
      'limit_reached'
    );
  });

  it('lets an organization get 20 bot keys an hour; revoked ones count', async () => {
    const { orgId, admin } = await organization();
    await insertBotKeys(admin, orgId, 19, null, 0);
    await owner.query(
      `UPDATE uts.org_bot_keys SET status = 'revoked', revoked_at = now(), revoked_by = $2
       WHERE id = (SELECT id FROM uts.org_bot_keys WHERE org_id = $1 LIMIT 1)`,
      [orgId, admin.accountId]
    );
    expect((await account.createBotKey(botKeyInput(admin, orgId).input)).outcome).toBe('created');
    expect((await account.createBotKey(botKeyInput(admin, orgId).input)).outcome).toBe(
      'rate_limited'
    );
  });

  it('puts two concurrent creates in one organization in order', async () => {
    const { orgId, admin } = await organization();
    await insertBotKeys(admin, orgId, 99);
    const first = await db.connect('uts_app_a');
    const second = await secondConnection();
    const racing = await new IdentityStore(first).transaction(async tx => {
      expect((await createBotKey(tx, botKeyInput(admin, orgId).input, null)).outcome).toBe(
        'created'
      );
      const result = second.account.createBotKey(botKeyInput(admin, orgId).input);
      await waitUntilBlocked(second.pid);
      return { result };
    });
    expect((await racing.result).outcome).toBe('limit_reached');
  });

  it('lists the live keys for the BFF, and revokes with a feed entry', async () => {
    const { orgId, admin } = await organization();
    expect(await account.listBotKeys({ ...admin, orgId })).toEqual({
      outcome: 'listed',
      botKeys: [],
    });
    const { token, id } = await createdBotKey(admin, orgId);
    const listed = await account.listBotKeys({ ...admin, orgId });
    expect(listed).toMatchObject({
      outcome: 'listed',
      botKeys: [
        { id, org: orgId, status: 'active', created_by: admin.accountId, last_used_at: null },
      ],
    });
    const revoke = (holder: Caller, keyId: string) =>
      account.revokeBotKey({ environment, ...holder, orgId, keyId });
    // A CLI token is refused at the route by the scope registry, before any store statement.
    const cli = await session({ accountId: admin.accountId });
    expect(await revoke(cli, id)).toEqual({
      outcome: 'not_org_admin',
      feedEntries: [],
    });
    const revoked = await revoke(admin, id);
    expect(revoked).toEqual({
      outcome: 'revoked',
      feedEntries: [expect.objectContaining({ kind: 'bot_key', id, revokedBefore: null })],
    });
    expect(await revoke(admin, id)).toEqual({
      outcome: 'already_revoked',
      feedEntries: revoked.feedEntries,
    });
    expect(await revoke(admin, randomUUID())).toEqual({ outcome: 'not_found', feedEntries: [] });
    expect(await lookupBotKey(new IdentityStore(patLogin), sha256(token))).toBeNull();
    const feed = await owner.query('SELECT kind FROM uts.revocations WHERE subject_id = $1', [id]);
    expect(feed.rows).toEqual([{ kind: 'bot_key' }]);
  });

  it('refuses a revoked, an expired or a blocked session when it lists', async () => {
    const { orgId, admin } = await organization();
    const key = await createdBotKey(admin, orgId);
    expect(await account.listBotKeys({ ...admin, orgId })).toMatchObject({
      outcome: 'listed',
      botKeys: [{ id: key.id }],
    });
    const expired = await webSession();
    const blocked = await webSession();
    await membership(orgId, expired.accountId, 'admin');
    await membership(orgId, blocked.accountId, 'admin');
    await owner.query(
      `UPDATE uts.browser_sessions SET idle_expires_at = now() - interval '1 minute' WHERE id = $1`,
      [expired.browserSessionId]
    );
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [blocked.accountId]
    );
    expect(await account.listBotKeys({ ...expired, orgId })).toEqual({
      outcome: 'invalid_session',
    });
    expect(await account.listBotKeys({ ...blocked, orgId })).toEqual({
      outcome: 'invalid_session',
    });
    await owner.query(
      `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
       WHERE id = $1`,
      [admin.browserSessionId]
    );
    expect(await account.listBotKeys({ ...admin, orgId })).toEqual({
      outcome: 'invalid_session',
    });
  });

  it('refuses a demoted admin, and a session that does not satisfy the live SSO policy', async () => {
    const { orgId, admin } = await organization();
    const key = await createdBotKey(admin, orgId);
    await owner.query(
      `UPDATE uts.org_bot_keys SET status = 'flagged', flagged_at = now() WHERE id = $1`,
      [key.id]
    );
    authorityFixture.member(admin.accountId, orgId, 'member');
    expect((await account.createBotKey(botKeyInput(admin, orgId).input)).outcome).toBe(
      'not_org_admin'
    );
    expect(await account.keepBotKey({ environment, ...admin, orgId, keyId: key.id })).toBe(
      'not_org_admin'
    );
    authorityFixture.member(admin.accountId, orgId, 'admin');
    const connection = `conn_${randomUUID()}`;
    const workosOrganization = `org_${randomUUID()}`;
    authorityFixture.connection(orgId, {
      workosConnectionId: connection,
      workosOrganizationId: workosOrganization,
    });
    authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
    authorityFixture.policy(orgId, 'required');
    expect((await account.createBotKey(botKeyInput(admin, orgId).input)).outcome).toBe(
      'org_sso_required'
    );
    expect(await account.keepBotKey({ environment, ...admin, orgId, keyId: key.id })).toBe(
      'org_sso_required'
    );
    expect(await account.listBotKeys({ ...admin, orgId })).toEqual({
      outcome: 'org_sso_required',
    });
    // A session the organization's identity provider signed in carries the proof the policy needs.
    const signedIn = await webSession({
      accountId: admin.accountId,
      amr: ['sso'],
      sso: { connection, organization: workosOrganization },
    });
    expect((await account.createBotKey(botKeyInput(signedIn, orgId).input)).outcome).toBe(
      'created'
    );
    expect(await account.listBotKeys({ ...signedIn, orgId })).toMatchObject({ outcome: 'listed' });
  });

  it('refuses every credential write once the original WorkOS connection is disabled', async () => {
    const orgId = randomUUID();
    const connection = `conn_${randomUUID()}`;
    const workosOrganization = `org_${randomUUID()}`;
    authorityFixture.connection(orgId, {
      workosConnectionId: connection,
      workosOrganizationId: workosOrganization,
    });
    authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
    const admin = await webSession({
      amr: ['sso'],
      sso: { connection, organization: workosOrganization },
    });
    authorityFixture.member(admin.accountId, orgId, 'admin');
    // Control: while the connection is live, the same session writes.
    const pat = await createdPat(admin);
    const key = await createdBotKey(admin, orgId);
    await owner.query(
      `UPDATE uts.org_bot_keys SET status = 'flagged', flagged_at = now() WHERE id = $1`,
      [key.id]
    );
    // The identity provider connection the session was minted under is disabled.
    authorityFixture.connectionStatus(connection, 'inactive');
    expect((await account.createPat(patInput(admin).input)).outcome).toBe('invalid_session');
    expect(await account.revokePat({ environment, ...admin, patId: pat.id })).toEqual({
      outcome: 'invalid_session',
      feedEntries: [],
    });
    expect((await account.createBotKey(botKeyInput(admin, orgId).input)).outcome).toBe(
      'invalid_session'
    );
    expect(await account.revokeBotKey({ environment, ...admin, orgId, keyId: key.id })).toEqual({
      outcome: 'invalid_session',
      feedEntries: [],
    });
    expect(await account.keepBotKey({ environment, ...admin, orgId, keyId: key.id })).toBe(
      'invalid_session'
    );
    // Nothing was written: the PAT is still active and the bot key still flagged.
    const pats = await owner.query<{ status: string }>(
      'SELECT status FROM uts.personal_access_tokens WHERE id = $1',
      [pat.id]
    );
    expect(pats.rows).toEqual([{ status: 'active' }]);
    const keys = await owner.query<{ status: string }>(
      'SELECT status FROM uts.org_bot_keys WHERE id = $1',
      [key.id]
    );
    expect(keys.rows).toEqual([{ status: 'flagged' }]);
  });
});

describe('OIDC trust policy row guards', () => {
  const CHECK_VIOLATION = '23514';
  const UNIQUE_VIOLATION = '23505';
  const FOREIGN_KEY_VIOLATION = '23503';

  async function inAppTransaction(work: () => Promise<void>) {
    await app.query('BEGIN');
    try {
      await work();
      await app.query('COMMIT');
    } catch (error) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  function policyAudit(type: string, attributes: Record<string, string>) {
    const base = auditEvent();
    return { ...base, type, data: { ...base.data, attributes } };
  }

  async function insertFreshPass(
    holder: { accountId: string; browserSessionId: string },
    action: 'oidc_policy_create' | 'pat_create' = 'oidc_policy_create'
  ): Promise<string> {
    const { rows } = await app.query<{ id: string }>(
      `INSERT INTO uts.gate_passes
         (account_id, browser_session_id, tier, action, satisfied_by, expires_at, status, consumed_at)
       VALUES ($1, $2, 'b', $3, '{recent_sign_in}', now() + interval '10 minutes', 'consumed', now())
       RETURNING id`,
      [holder.accountId, holder.browserSessionId, action]
    );
    return rows[0].id;
  }

  async function insertPolicy(accountId: string, gatePassId: string | null): Promise<string> {
    const { rows } = await app.query<{ id: string }>(
      `INSERT INTO uts.oidc_trust_policies
         (org_id, bot_user_id, name, issuer, subject_pattern, created_by, gate_pass_id)
       VALUES (gen_random_uuid(), $1, 'ci', 'https://issuer.example', 'repo:acme/app', $2, $3)
       RETURNING id`,
      [`bot-sa-${randomUUID()}`, accountId, gatePassId]
    );
    return rows[0].id;
  }

  /** An active policy inserted by the owner, which bypasses the app-only lifecycle triggers. */
  async function insertActivePolicy(): Promise<{ id: string; accountId: string }> {
    const accountId = await insertAccount(owner);
    const { rows } = await owner.query<{ id: string }>(
      `INSERT INTO uts.oidc_trust_policies
         (org_id, bot_user_id, name, issuer, subject_pattern, created_by, created_at)
       VALUES (gen_random_uuid(), $1, 'ci', 'https://issuer.example', 'repo:acme/app', $2,
         now() - interval '1 hour')
       RETURNING id`,
      [`bot-sa-${randomUUID()}`, accountId]
    );
    return { id: rows[0].id, accountId };
  }

  it('refuses app inserts without a fresh consumed Tier B oidc_policy_create pass', async () => {
    const holder = await webSession();
    const openPass = await insertGatePass(
      owner,
      holder.accountId,
      'oidc_policy_create',
      holder.browserSessionId
    );
    const stale = await owner.query<{ id: string }>(
      `INSERT INTO uts.gate_passes
         (account_id, browser_session_id, tier, action, satisfied_by, passed_at, expires_at,
          status, consumed_at)
       VALUES ($1, $2, 'b', 'oidc_policy_create', '{recent_sign_in}',
         now() - interval '20 minutes', now() - interval '10 minutes', 'consumed',
         now() - interval '20 minutes')
       RETURNING id`,
      [holder.accountId, holder.browserSessionId]
    );

    for (const gatePassId of [null, openPass, stale.rows[0].id]) {
      expect(
        await sqlStateOf(() =>
          inAppTransaction(async () => {
            await insertPolicy(holder.accountId, gatePassId);
          })
        )
      ).toBe(CHECK_VIOLATION);
    }
  });

  it('refuses app inserts with a wrong-action, wrong-owner, or reused pass', async () => {
    const holder = await webSession();
    const other = await webSession();

    expect(
      await sqlStateOf(() =>
        inAppTransaction(async () => {
          const pass = await insertFreshPass(holder, 'pat_create');
          await insertPolicy(holder.accountId, pass);
        })
      )
    ).toBe(FOREIGN_KEY_VIOLATION);

    expect(
      await sqlStateOf(() =>
        inAppTransaction(async () => {
          const pass = await insertFreshPass(other);
          await insertPolicy(holder.accountId, pass);
        })
      )
    ).toBe(FOREIGN_KEY_VIOLATION);

    expect(
      await sqlStateOf(() =>
        inAppTransaction(async () => {
          const pass = await insertFreshPass(holder);
          await insertPolicy(holder.accountId, pass);
          await insertPolicy(holder.accountId, pass);
        })
      )
    ).toBe(UNIQUE_VIOLATION);
  });

  it('requires matching same-transaction creation audit evidence', async () => {
    const holder = await webSession();

    expect(
      await sqlStateOf(() =>
        inAppTransaction(async () => {
          const pass = await insertFreshPass(holder);
          await insertPolicy(holder.accountId, pass);
        })
      )
    ).toBe(CHECK_VIOLATION);

    expect(
      await sqlStateOf(() =>
        inAppTransaction(async () => {
          const pass = await insertFreshPass(holder);
          const policyId = await insertPolicy(holder.accountId, pass);
          await insertAudit(
            app,
            policyAudit('ai.kilo.uts.oidc_policy.created', {
              policyId,
              gatePassId: randomUUID(),
            })
          );
        })
      )
    ).toBe(CHECK_VIOLATION);

    await inAppTransaction(async () => {
      const pass = await insertFreshPass(holder);
      const policyId = await insertPolicy(holder.accountId, pass);
      await insertAudit(
        app,
        policyAudit('ai.kilo.uts.oidc_policy.created', { policyId, gatePassId: pass })
      );
    });
    const stored = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.oidc_trust_policies WHERE created_by = $1',
      [holder.accountId]
    );
    expect(stored.rows[0].count).toBe(1);
  });

  it('allows only display-only last_used_at touches on active policies', async () => {
    const { id } = await insertActivePolicy();
    expect(
      await app.query('UPDATE uts.oidc_trust_policies SET last_used_at = now() WHERE id = $1', [id])
    ).toMatchObject({ rowCount: 1 });
    const first = await owner.query<{ last_used_at: Date | null }>(
      'SELECT last_used_at FROM uts.oidc_trust_policies WHERE id = $1',
      [id]
    );
    expect(first.rows[0].last_used_at).toBeInstanceOf(Date);

    await owner.query(
      `UPDATE uts.oidc_trust_policies SET last_used_at = now() - interval '2 hours' WHERE id = $1`,
      [id]
    );
    expect(
      await app.query('UPDATE uts.oidc_trust_policies SET last_used_at = now() WHERE id = $1', [id])
    ).toMatchObject({ rowCount: 1 });

    for (const value of [
      `last_used_at - interval '1 hour'`,
      'last_used_at',
      `'infinity'::timestamptz`,
      `'-infinity'::timestamptz`,
      `created_at - interval '1 second'`,
      `now() + interval '1 minute'`,
    ]) {
      expect(
        await sqlStateOf(() =>
          app.query(`UPDATE uts.oidc_trust_policies SET last_used_at = ${value} WHERE id = $1`, [
            id,
          ])
        )
      ).toBe(CHECK_VIOLATION);
    }
    for (const statement of [
      `UPDATE uts.oidc_trust_policies SET status = 'bogus' WHERE id = $1`,
      `UPDATE uts.oidc_trust_policies SET revoked_by = 'admin' WHERE id = $1`,
      `UPDATE uts.oidc_trust_policies SET status = 'revoked', revoked_at = now(), revoked_by = 'admin' WHERE id = $1`,
      `UPDATE uts.oidc_trust_policies SET last_used_at = now(), status = 'revoked', revoked_at = now(), revoked_by = 'admin' WHERE id = $1`,
      `UPDATE uts.oidc_trust_policies SET status = status WHERE id = $1`,
    ]) {
      expect(await sqlStateOf(() => app.query(statement, [id]))).toBe(CHECK_VIOLATION);
    }
  });

  it('requires revocation audit and feed evidence and rejects unrelated column changes', async () => {
    const revoke = async (
      policyId: string,
      options: {
        audit?: boolean;
        auditPolicyId?: string;
        feedSeconds?: number | null;
        lastUsedAt?: boolean;
      } = {}
    ) =>
      inAppTransaction(async () => {
        const lastUsed = options.lastUsedAt ? ', last_used_at = now()' : '';
        await app.query(
          `UPDATE uts.oidc_trust_policies
           SET status = 'revoked', revoked_at = now(), revoked_by = 'admin'${lastUsed}
           WHERE id = $1`,
          [policyId]
        );
        if (options.audit) {
          await insertAudit(
            app,
            policyAudit('ai.kilo.uts.oidc_policy.revoked', {
              policyId: options.auditPolicyId ?? policyId,
            })
          );
        }
        if (options.feedSeconds !== null) {
          await app.query(
            `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
             VALUES ('grant', $1, now() + make_interval(secs => $2::double precision))`,
            [policyId, options.feedSeconds ?? 900]
          );
        }
      });

    const missingAudit = await insertActivePolicy();
    expect(await sqlStateOf(() => revoke(missingAudit.id))).toBe(CHECK_VIOLATION);

    const auditWithoutFeed = await insertActivePolicy();
    expect(
      await sqlStateOf(() => revoke(auditWithoutFeed.id, { audit: true, feedSeconds: null }))
    ).toBe(CHECK_VIOLATION);

    const shortFeed = await insertActivePolicy();
    expect(await sqlStateOf(() => revoke(shortFeed.id, { audit: true, feedSeconds: 600 }))).toBe(
      CHECK_VIOLATION
    );

    const priorAudit = await insertActivePolicy();
    await insertAudit(
      app,
      policyAudit('ai.kilo.uts.oidc_policy.revoked', { policyId: priorAudit.id })
    );
    expect(await sqlStateOf(() => revoke(priorAudit.id, { feedSeconds: 900 }))).toBe(
      CHECK_VIOLATION
    );

    const smuggled = await insertActivePolicy();
    expect(
      await sqlStateOf(() =>
        revoke(smuggled.id, { audit: true, feedSeconds: 900, lastUsedAt: true })
      )
    ).toBe(CHECK_VIOLATION);

    const valid = await insertActivePolicy();
    await revoke(valid.id, { audit: true, feedSeconds: 900 });
    const stored = await owner.query<{ status: string }>(
      'SELECT status FROM uts.oidc_trust_policies WHERE id = $1',
      [valid.id]
    );
    expect(stored.rows).toEqual([{ status: 'revoked' }]);
  });

  it('retains a browser session whose gate pass backs an OIDC trust policy', async () => {
    const holder = await webSession();
    await owner.query(
      `UPDATE uts.browser_sessions
       SET created_at = now() - interval '20 days', last_seen_at = now() - interval '16 days',
           idle_expires_at = now() - interval '2 days', expires_at = now() + interval '10 days'
       WHERE id = $1`,
      [holder.browserSessionId]
    );
    const gatePassId = await insertGatePass(
      owner,
      holder.accountId,
      'oidc_policy_create',
      holder.browserSessionId
    );
    await owner.query(
      `INSERT INTO uts.oidc_trust_policies
         (org_id, bot_user_id, name, issuer, subject_pattern, created_by, gate_pass_id)
       VALUES (gen_random_uuid(), $1, 'ci', 'https://issuer.example', 'repo:acme/app', $2, $3)`,
      [`bot-sa-${randomUUID()}`, holder.accountId, gatePassId]
    );
    expect(
      await sqlStateOf(() =>
        app.query('DELETE FROM uts.browser_sessions WHERE id = $1', [holder.browserSessionId])
      )
    ).toBe(CHECK_VIOLATION);
  });
});

describe('org-bound PAT admission', () => {
  it('admits any member, refuses a non-member, and enforces the live SSO policy', async () => {
    const { orgId, member } = await organization();
    const outsider = await webSession();
    expect((await account.createPat(patInput(member, { orgId }).input)).outcome).toBe('created');
    expect((await account.createPat(patInput(outsider, { orgId }).input)).outcome).toBe(
      'org_denied'
    );
    const connection = `conn_${randomUUID()}`;
    const workosOrganization = `org_${randomUUID()}`;
    authorityFixture.connection(orgId, {
      workosConnectionId: connection,
      workosOrganizationId: workosOrganization,
    });
    authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
    authorityFixture.policy(orgId, 'required');
    expect((await account.createPat(patInput(member, { orgId }).input)).outcome).toBe(
      'org_sso_required'
    );
    const signedIn = await webSession({
      accountId: member.accountId,
      amr: ['sso'],
      sso: { connection, organization: workosOrganization },
    });
    expect((await account.createPat(patInput(signedIn, { orgId }).input)).outcome).toBe('created');
    // A personal PAT never reads the organization authority.
    expect((await account.createPat(patInput(member).input)).outcome).toBe('created');
  });
});

describe('versioned admission fence', () => {
  it('refuses org PAT and bot-key creation when a newer subject operation fences the prefetched admission', async () => {
    const { orgId, admin, member } = await organization();
    const versionedAt = (version: number) =>
      identityStoreAccount(new IdentityStore(app), {
        orgs: async input => {
          const answer = await authorityFixture.orgs(input);
          return answer.outcome === 'ok' ? { ...answer, authority_version: version } : answer;
        },
        sso: authorityFixture.sso,
      });
    for (const accountId of [member.accountId, admin.accountId]) {
      await owner.query(
        `INSERT INTO uts.subject_operations
           (operation_id, operation, target, source_version, feed_entries, created_at, expires_at)
         VALUES ($1, 'membership_sync', $2, 42, '[]'::jsonb, now(), now() + interval '7 days')`,
        [randomUUID(), accountId]
      );
    }
    const stale = versionedAt(41);
    await expect(stale.createPat(patInput(member, { orgId }).input)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    await expect(stale.createBotKey(botKeyInput(admin, orgId).input)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    const pats = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.personal_access_tokens WHERE account_id = $1',
      [member.accountId]
    );
    expect(pats.rows[0].count).toBe(0);
    const keys = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.org_bot_keys WHERE org_id = $1',
      [orgId]
    );
    expect(keys.rows[0].count).toBe(0);
    // A fresh admission at the newest operation version mints both credentials.
    const fresh = versionedAt(42);
    expect((await fresh.createPat(patInput(member, { orgId }).input)).outcome).toBe('created');
    expect((await fresh.createBotKey(botKeyInput(admin, orgId).input)).outcome).toBe('created');
  });
});

describe('member removal', () => {
  it('refuses a keep when its keeper loses the session while waiting for the key', async () => {
    const { orgId, admin } = await organization();
    const key = await createdBotKey(admin, orgId);
    await owner.query(
      `UPDATE uts.org_bot_keys SET status = 'flagged', flagged_at = now() WHERE id = $1`,
      [key.id]
    );
    const holder = await db.connectAsOwner();
    const keeper = await secondConnection();
    await holder.query('BEGIN');
    try {
      await holder.query('SELECT id FROM uts.org_bot_keys WHERE id = $1 FOR UPDATE', [key.id]);
      const keep = keeper.account.keepBotKey({ environment, ...admin, orgId, keyId: key.id });
      const settled = Promise.allSettled([keep]);
      try {
        await waitUntilBlocked(keeper.pid);
        await holder.query(
          `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(),
          revoke_reason = 'user_revoke' WHERE id = $1`,
          [admin.grantId]
        );
        await holder.query('COMMIT');
      } finally {
        await holder.query('ROLLBACK');
        await settled;
      }
      expect(await keep).toBe('invalid_session');
      expect(
        (await owner.query('SELECT status FROM uts.org_bot_keys WHERE id = $1', [key.id])).rows
      ).toEqual([{ status: 'flagged' }]);
      expect(
        (await auditRows(admin.accountId)).filter(row => row.type === 'ai.kilo.uts.bot_key.kept')
      ).toEqual([]);
    } finally {
      await holder.query('ROLLBACK');
    }
  });
});

/**
 * A browser session of the web BFF that signed in `minutesAgo` minutes ago with `amr`, by `kind`:
 * `signed_in` holds a UTS sign-in cookie and a BFF handle, as the code exchange leaves it;
 * `bridged` holds only a handle, with `amr` `legacy_session`, as the legacy bridge creates it;
 * `no_handle` holds only the cookie (the BFF never exchanged a code in it). A `kilo-web` token names
 * the session in `sid`, so the caller passes it as `grantId`.
 */
async function webSession(
  options: {
    minutesAgo?: number;
    amr?: string[];
    accountId?: string;
    kind?: 'signed_in' | 'bridged' | 'no_handle';
    sso?: { connection: string; organization: string };
    kid?: string;
  } = {}
) {
  const accountId = options.accountId ?? (await insertAccount(owner));
  const kind = options.kind ?? 'signed_in';
  const result = await owner.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at,
       expires_at, handle_hash, handle_issued_at, handle_auth_time, handle_amr,
       sso_connection_id, sso_organization_id)
     VALUES ($1, $2, now() - make_interval(mins => $3::integer), $4::uts.auth_method[],
       now() + interval '14 days', now() + interval '30 days', $5, CASE WHEN $6::boolean THEN now() END,
       CASE WHEN $6::boolean THEN now() - make_interval(mins => $3::integer) END,
       CASE WHEN $6::boolean THEN $4::uts.auth_method[] END, $7, $8)
     RETURNING id`,
    [
      accountId,
      kind === 'bridged' ? null : randomBytes(32),
      options.minutesAgo ?? 1,
      options.amr ?? (kind === 'bridged' ? ['legacy_session'] : ['oauth']),
      kind === 'no_handle' ? null : randomBytes(32),
      kind !== 'no_handle',
      options.sso?.connection ?? null,
      options.sso?.organization ?? null,
    ]
  );
  const sessionId = result.rows[0].id;
  return {
    accountId,
    grantId: sessionId,
    browserSessionId: sessionId,
    orgId: null,
    kid: options.kid ?? TOKEN_KID,
  };
}

describe('the web BFF’s browser session on the account statements', () => {
  it('creates, lists and revokes a PAT, with the pass on the browser session', async () => {
    const web = await webSession();
    const { id, token } = await createdPat(web);
    const pass = await owner.query(
      `SELECT pass.browser_session_id, pass.device_session_id, pass.satisfied_by::text[] AS satisfied_by
       FROM uts.gate_passes AS pass JOIN uts.personal_access_tokens AS pat ON pat.gate_pass_id = pass.id
       WHERE pat.id = $1`,
      [id]
    );
    expect(pass.rows).toEqual([
      {
        browser_session_id: web.browserSessionId,
        device_session_id: null,
        satisfied_by: ['recent_sign_in'],
      },
    ]);
    expect(await lookupPat(new IdentityStore(patLogin), sha256(token))).toMatchObject({
      pat_id: id,
      account_id: web.accountId,
    });
    const listed = await account.listPats(web);
    expect(listed.outcome === 'listed' ? listed.pats.map(pat => pat.id) : listed).toEqual([id]);
    expect((await account.revokePat({ environment, ...web, patId: id })).outcome).toBe('revoked');
    const [created] = await auditRows(web.accountId);
    expect(created.event.data.attributes).toMatchObject({
      patId: id,
      grantId: web.grantId,
      clientId: 'kilo-web',
    });
  });

  it('refuses to act for another account: its session, its PATs and its list stay out of reach', async () => {
    const web = await webSession();
    const victim = await webSession();
    const victimPat = await createdPat(victim);
    // The signed-in user's subject with another account's browser session in `sid`.
    const crossed = {
      accountId: web.accountId,
      grantId: victim.grantId,
      orgId: null,
      kid: TOKEN_KID,
    };
    expect((await account.createPat(patInput(crossed).input)).outcome).toBe('invalid_session');
    expect(await account.listPats(crossed)).toEqual({ outcome: 'invalid_session' });
    expect(await account.revokePat({ environment, ...crossed, patId: victimPat.id })).toEqual({
      outcome: 'invalid_session',
      feedEntries: [],
    });
    // The signed-in user's own session cannot reach the other account's PAT either.
    expect(await account.revokePat({ environment, ...web, patId: victimPat.id })).toEqual({
      outcome: 'not_found',
      feedEntries: [],
    });
    expect(await account.listPats(web)).toEqual({ outcome: 'listed', pats: [] });
    const victimList = await account.listPats(victim);
    expect(
      victimList.outcome === 'listed' ? victimList.pats.map(pat => pat.id) : victimList
    ).toEqual([victimPat.id]);
    const ownedByWeb = await owner.query(
      'SELECT 1 FROM uts.personal_access_tokens WHERE account_id = $1',
      [web.accountId]
    );
    expect(ownedByWeb.rowCount).toBe(0);
  });

  it('refuses a session without a BFF handle, an ended session, and one a subject revocation covers', async () => {
    const noHandle = await webSession({ kind: 'no_handle' });
    const ended = await webSession();
    await owner.query(
      `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
       WHERE id = $1`,
      [ended.browserSessionId]
    );
    const covered = await webSession();
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
       VALUES ('subject', $1, now(), now() + interval '20 minutes')`,
      [covered.accountId]
    );
    for (const caller of [noHandle, ended, covered]) {
      expect((await account.createPat(patInput(caller).input)).outcome).toBe('invalid_session');
      expect(await account.listPats(caller)).toEqual({ outcome: 'invalid_session' });
    }
  });

  it('gates a create on that session: an old sign-in is refused with one denied row per session, a passkey step-up of it passes', async () => {
    const web = await webSession({ minutesAgo: 30 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await account.createPat(patInput(web).input)).outcome).toBe('gate_required');
    }
    const rows = await auditRows(web.accountId);
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.gate.refused']);
    expect(rows[0].event.data.attributes).toMatchObject({
      action: 'pat_create',
      tier: 'b',
      sessionId: web.browserSessionId,
      clientId: 'kilo-web',
    });
    const passkey = await owner.query<{ id: string }>(
      `INSERT INTO uts.passkey_credentials (account_id, credential_id, public_key, backup_eligible,
         backed_up, rp_id, name, added_at, user_handle, gate_pass_id)
       VALUES ($1, $2, $3, false, false, 'app.kilo.ai', 'laptop', now() - interval '30 days', $4, $5)
       RETURNING id`,
      [
        web.accountId,
        randomBytes(32),
        randomBytes(32),
        randomBytes(32),
        await insertGatePass(owner, web.accountId, 'passkey_add'),
      ]
    );
    await owner.query(
      `INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id, expires_at)
       VALUES ($1, $2, 'gate', $3, now() + interval '10 minutes')`,
      [web.accountId, web.browserSessionId, passkey.rows[0].id]
    );
    expect((await account.createPat(patInput(web).input)).outcome).toBe('created');
  });

  it('binds a PAT only to an organization the live authority admits the BFF session to', async () => {
    const web = await webSession();
    const orgId = randomUUID();
    await membership(orgId, web.accountId, 'member');
    const bound = await createdPat(web, { orgId });
    const row = await owner.query('SELECT org_id FROM uts.personal_access_tokens WHERE id = $1', [
      bound.id,
    ]);
    expect(row.rows).toEqual([{ org_id: orgId }]);
    // No live membership in the named organization: the BFF session alone never binds it.
    expect((await account.createPat(patInput(web, { orgId: randomUUID() }).input)).outcome).toBe(
      'org_denied'
    );
    // A required SSO policy binds only a session carrying that organization's proof.
    authorityFixture.policy(orgId, 'required');
    authorityFixture.connection(orgId, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `org_${randomUUID()}`,
    });
    expect((await account.createPat(patInput(web, { orgId }).input)).outcome).toBe(
      'org_sso_required'
    );
  });

  it('refuses a legacy-bridged session at every tier B gate, while a signed-in web session within 10 minutes passes', async () => {
    const orgId = randomUUID();
    const accountId = await insertAccount(owner);
    await membership(orgId, accountId, 'admin');
    // The bridge records the web app's sign-in time; one minute ago is still no UTS sign-in.
    const bridged = await webSession({ accountId, kind: 'bridged', minutesAgo: 1 });
    const signedIn = await webSession({ accountId, minutesAgo: 1 });

    expect((await account.createPat(patInput(bridged).input)).outcome).toBe('gate_required');
    expect((await account.createBotKey(botKeyInput(bridged, orgId).input)).outcome).toBe(
      'gate_required'
    );
    const botUserId = `bot-sa-${randomUUID()}`;
    authorityFixture.member(botUserId, orgId, 'member');
    expect(
      (
        await account.createOidcPolicy({
          environment,
          ...bridged,
          orgId,
          botUserId,
          name: 'ci',
          issuer: 'https://issuer.example',
          subjectPattern: 'repo:acme/app',
        })
      ).outcome
    ).toBe('gate_required');
    const key = await createdBotKey(signedIn, orgId);
    await owner.query(
      `UPDATE uts.org_bot_keys SET status = 'flagged', flagged_at = now() WHERE id = $1`,
      [key.id]
    );
    expect(await account.keepBotKey({ environment, ...bridged, orgId, keyId: key.id })).toBe(
      'gate_required'
    );
    const written = await owner.query(
      `SELECT
         (SELECT count(*) FROM uts.personal_access_tokens WHERE account_id = $1)::integer AS pats,
         (SELECT count(*) FROM uts.org_bot_keys WHERE org_id = $2)::integer AS keys,
         (SELECT status FROM uts.org_bot_keys WHERE id = $3)::text AS key_status`,
      [accountId, orgId, key.id]
    );
    expect(written.rows).toEqual([{ pats: 0, keys: 1, key_status: 'flagged' }]);

    expect(await account.keepBotKey({ environment, ...signedIn, orgId, keyId: key.id })).toBe(
      'kept'
    );
    expect((await account.createPat(patInput(signedIn).input)).outcome).toBe('created');
  });

  it('lets the BFF manage bot keys, and keeps a flagged key behind the gate', async () => {
    const orgId = randomUUID();
    const admin = await webSession();
    const member = await webSession();
    await membership(orgId, admin.accountId, 'admin');
    await membership(orgId, member.accountId, 'member');
    expect((await account.createBotKey(botKeyInput(member, orgId).input)).outcome).toBe(
      'not_org_admin'
    );
    const cli = await session();
    expect((await account.createBotKey(botKeyInput(cli, orgId).input)).outcome).toBe(
      'not_org_admin'
    );
    const key = await createdBotKey(admin, orgId);
    await owner.query(
      `UPDATE uts.org_bot_keys SET status = 'flagged', flagged_at = now() WHERE id = $1`,
      [key.id]
    );
    const stale = await webSession({ accountId: admin.accountId, minutesAgo: 30 });
    expect(await account.keepBotKey({ environment, ...stale, orgId, keyId: key.id })).toBe(
      'gate_required'
    );
    expect(await account.keepBotKey({ environment, ...admin, orgId, keyId: key.id })).toBe('kept');
    expect(
      (await account.revokeBotKey({ environment, ...admin, orgId, keyId: key.id })).outcome
    ).toBe('revoked');
  });
});

/**
 * An emergency removal leaves a token's signing `kid` dead for good: the runtime tombstone table
 * keeps it permanently, and the feed's `kid` row covers the window a verifier may still hold the
 * key set. Every account statement checks both, so a validly signed token under that `kid` acts on
 * no session and writes nothing.
 */
describe('a token signed under a revoked kid', () => {
  const tokenKey = (signer: number, fill: string) => tokenKid(signer, fill.repeat(43));

  it('refuses every PAT and bot-key statement, and writes no row', async () => {
    const orgId = randomUUID();
    const holder = await webSession({ kid: tokenKey(7, 'B') });
    await membership(orgId, holder.accountId, 'admin');
    // A live bot key of the organization, created before the removal, must survive untouched.
    const key = await createdBotKey(holder, orgId);
    await owner.query('INSERT INTO uts.runtime_delegation_revoked_keys (kid) VALUES ($1)', [
      holder.kid,
    ]);
    const counts = () =>
      owner.query<{ pats: number; keys: number }>(
        `SELECT (SELECT count(*) FROM uts.personal_access_tokens WHERE account_id = $1)::integer
           AS pats,
         (SELECT count(*) FROM uts.org_bot_keys WHERE org_id = $2)::integer AS keys`,
        [holder.accountId, orgId]
      );
    const before = (await counts()).rows[0];

    expect((await account.createPat(patInput(holder).input)).outcome).toBe('invalid_session');
    expect(await account.listPats(holder)).toEqual({ outcome: 'invalid_session' });
    expect(await account.revokePat({ environment, ...holder, patId: randomUUID() })).toEqual({
      outcome: 'invalid_session',
      feedEntries: [],
    });
    expect((await account.createBotKey(botKeyInput(holder, orgId).input)).outcome).toBe(
      'invalid_session'
    );
    expect(await account.listBotKeys({ ...holder, orgId })).toEqual({
      outcome: 'invalid_session',
    });
    expect(await account.revokeBotKey({ environment, ...holder, orgId, keyId: key.id })).toEqual({
      outcome: 'invalid_session',
      feedEntries: [],
    });

    // Nothing was written, and the live bot key the caller cannot reach is still active.
    expect((await counts()).rows[0]).toEqual(before);
    const survived = await owner.query<{ status: string }>(
      'SELECT status FROM uts.org_bot_keys WHERE id = $1',
      [key.id]
    );
    expect(survived.rows).toEqual([{ status: 'active' }]);
  });

  it('refuses a token whose kid only the feed revocation row names', async () => {
    const holder = await session({ kid: tokenKey(8, 'C') });
    // The row `POST /internal/keys/revoke-kid` records, through its one write path (0048).
    await operator.query(
      `SELECT uts.revoke_signing_key('development', $1, now() + interval '1 day',
         'staff-operator', 8, 0, 'staff-session')`,
      [holder.kid]
    );
    // Drop the permanent tombstone the trigger mirrored, so only the feed row can refuse.
    await owner.query('DELETE FROM uts.runtime_delegation_revoked_keys WHERE kid = $1', [
      holder.kid,
    ]);
    expect(await account.listPats(holder)).toEqual({ outcome: 'invalid_session' });
    expect((await account.createPat(patInput(holder).input)).outcome).toBe('invalid_session');
  });
});

describe('multi-scope PATs and WorkOS SSO provenance', () => {
  it('persists scopes and verified WorkOS SSO provenance, isolates lookup targets per workload, and never leaks SSO onto non-SSO org PATs', async () => {
    const ssoOrgId = randomUUID();
    const nonSsoOrgId = randomUUID();
    const holder = await webSession({
      amr: ['sso'],
      sso: { connection: 'conn_workos_pat_1', organization: 'org_workos_pat_1' },
    });
    authorityFixture.member(holder.accountId, ssoOrgId, 'member');
    authorityFixture.policy(ssoOrgId, 'required');
    authorityFixture.connection(ssoOrgId, {
      workosConnectionId: 'conn_workos_pat_1',
      workosOrganizationId: 'org_workos_pat_1',
    });
    authorityFixture.domain(ssoOrgId, 'pat-sso.example');
    authorityFixture.member(holder.accountId, nonSsoOrgId, 'member');

    // 1. Multi-scope PAT bound to an SSO-required organization stamps SSO provenance.
    const multi = await createdPat(holder, {
      orgId: ssoOrgId,
      scope: 'kilo-gateway:inference',
      scopes: [
        'kilo-gateway:inference',
        'cloud-agent-next:sandboxes.v1.use',
        'cloud-agent-next:sandboxes.v1.config',
      ],
    });
    expect(multi.result.ssoOrg).toBe('org_workos_pat_1');

    // Lookup via ai-gateway target sees ONLY inference scope + sso_organization_id.
    const patStore = new IdentityStore(patLogin);
    const inferenceLookup = await lookupPat(patStore, sha256(multi.token), INFERENCE_TARGET);
    expect(inferenceLookup).toMatchObject({
      pat_id: multi.id,
      account_id: holder.accountId,
      audience: 'kilo-gateway',
      scope: 'kilo-gateway:inference',
      scopes: ['kilo-gateway:inference'],
      org_id: ssoOrgId,
      sso_organization_id: 'org_workos_pat_1',
    });

    // Lookup via cloud-agent-next target sees ONLY sandbox scopes + sso_organization_id.
    const sandboxLookup = await lookupPat(patStore, sha256(multi.token), SANDBOX_V1_PAT_TARGET);
    expect(sandboxLookup).toMatchObject({
      pat_id: multi.id,
      account_id: holder.accountId,
      audience: 'cloud-agent-next',
      scope: 'cloud-agent-next:sandboxes.v1.config',
      scopes: ['cloud-agent-next:sandboxes.v1.config', 'cloud-agent-next:sandboxes.v1.use'],
      org_id: ssoOrgId,
      sso_organization_id: 'org_workos_pat_1',
    });

    // 2. Same SSO browser session minting a PAT for a DIFFERENT non-SSO org must NOT stamp Org A's WorkOS ID.
    const nonSso = await createdPat(holder, {
      orgId: nonSsoOrgId,
      scope: 'kilo-gateway:inference',
      scopes: ['kilo-gateway:inference'],
    });
    expect(nonSso.result.ssoOrg).toBeNull();
    const nonSsoLookup = await lookupPat(patStore, sha256(nonSso.token), INFERENCE_TARGET);
    expect(nonSsoLookup).toMatchObject({
      pat_id: nonSso.id,
      org_id: nonSsoOrgId,
      sso_organization_id: null,
    });
    // And cloud-agent-next target cannot resolve an inference-only PAT.
    expect(await lookupPat(patStore, sha256(nonSso.token), SANDBOX_V1_PAT_TARGET)).toBeNull();

    // 3. listPats returns both `scopes` and `sso_org`.
    const listed = await account.listPats(holder);
    expect(listed.outcome).toBe('listed');
    if (listed.outcome === 'listed') {
      const ssoRow = listed.pats.find(p => p.id === multi.id);
      expect(ssoRow).toMatchObject({
        scope: 'cloud-agent-next:sandboxes.v1.config',
        scopes: [
          'cloud-agent-next:sandboxes.v1.config',
          'cloud-agent-next:sandboxes.v1.use',
          'kilo-gateway:inference',
        ],
        org: ssoOrgId,
        sso_org: 'org_workos_pat_1',
      });
      const nonSsoRow = listed.pats.find(p => p.id === nonSso.id);
      expect(nonSsoRow).toMatchObject({
        org: nonSsoOrgId,
        sso_org: null,
      });
    }

    // 4. DB CHECK constraints make impossible states impossible.
    const badPass1 = await insertGatePass(owner, holder.accountId, 'pat_create');
    expect(
      await sqlStateOf(() =>
        owner.query(
          `INSERT INTO uts.personal_access_tokens
             (account_id, name, token_hash, last_four, audience, scope, scopes, org_id,
              sso_organization_id, sso_connection_id, gate_pass_id, expires_at)
           VALUES ($1, 'bad-personal-sso', $2, 'abcd', 'kilo-gateway', 'kilo-gateway:inference',
             '{kilo-gateway:inference}', NULL, 'org_workos_1', 'conn_1', $3, now() + interval '30 days')`,
          [holder.accountId, randomBytes(32), badPass1]
        )
      )
    ).toBe('23514');

    const badPass2 = await insertGatePass(owner, holder.accountId, 'pat_create');
    expect(
      await sqlStateOf(() =>
        owner.query(
          `INSERT INTO uts.personal_access_tokens
             (account_id, name, token_hash, last_four, audience, scope, scopes, gate_pass_id, expires_at)
           VALUES ($1, 'bad-scope-mismatch', $2, 'abcd', 'kilo-gateway', 'kilo-gateway:inference',
             '{cloud-agent-next:sandboxes.v1.use}', $3, now() + interval '30 days')`,
          [holder.accountId, randomBytes(32), badPass2]
        )
      )
    ).toBe('23514');

    // 5. Inconsistent legacy row whose stored audience disagrees with its scope misses lookup.
    const mismatchedHash = randomBytes(32);
    const badPass3 = await insertGatePass(owner, holder.accountId, 'pat_create');
    await owner.query(
      `INSERT INTO uts.personal_access_tokens
         (account_id, name, token_hash, last_four, audience, scope, gate_pass_id, expires_at)
       VALUES ($1, 'legacy-bad-aud', $2, 'abcd', 'uts', 'kilo-gateway:inference', $3, now() + interval '30 days')`,
      [holder.accountId, mismatchedHash, badPass3]
    );
    expect(await lookupPat(patStore, mismatchedHash, INFERENCE_TARGET)).toBeNull();

    // 6. Raw uts_app SQL insert cannot forge SSO provenance from a non-SSO browser session.
    const nonSsoSession = await webSession();
    expect(
      await sqlStateOf(async () => {
        await app.query('BEGIN');
        try {
          const pass = await app.query<{ id: string }>(
            `INSERT INTO uts.gate_passes (account_id, browser_session_id, tier, action,
               satisfied_by, expires_at, status, consumed_at)
             VALUES ($1, $2, 'b', 'pat_create', '{recent_sign_in}', now() + interval '10 minutes',
               'consumed', now())
             RETURNING id`,
            [nonSsoSession.accountId, nonSsoSession.browserSessionId]
          );
          await app.query(
            `INSERT INTO uts.personal_access_tokens
               (account_id, name, token_hash, last_four, audience, scope, scopes, org_id,
                sso_organization_id, sso_connection_id, gate_pass_id, expires_at)
             VALUES ($1, 'forged-sso', $2, 'abcd', 'kilo-gateway', 'kilo-gateway:inference',
               '{kilo-gateway:inference}', $3, 'org_workos_forged', 'conn_forged', $4, now() + interval '30 days')`,
            [nonSsoSession.accountId, randomBytes(32), ssoOrgId, pass.rows[0].id]
          );
          await app.query('COMMIT');
        } catch (err) {
          await app.query('ROLLBACK');
          throw err;
        }
      })
    ).toBe('23514');
  });
});
