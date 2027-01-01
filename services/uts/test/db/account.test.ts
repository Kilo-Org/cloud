import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { tokenKid, type UtsOrgsListRequest } from '@kilocode/uts-contracts';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createBotKey, createPat } from '../../src/account/credential-writes';
import { type AccountStore, identityStoreAccount } from '../../src/account/store';
import { IdentityStore } from '../../src/db/client';
import { lookupBotKey, lookupPat } from '../../src/db/lookups';
import {
  type SignWorkloadInferenceToken,
  exchangeWorkloadOidcToken,
} from '../../src/oidc-exchange/endpoint';
import { clearOidcJwksCache } from '../../src/oidc-exchange/ssrf-jwks';
import { clearOidcPolicyTouchCache, touchOidcPolicyLastUsed } from '../../src/oidc-exchange/store';
import { INFERENCE_TARGET, SANDBOX_V1_PAT_TARGET } from '../../src/pat/http';
import { createSecret, lastFour } from '../../src/pat/format';
import { hexOfHash } from '../pat-format-support';
import { TestDatabase, insertAccount, insertGatePass, sqlStateOf } from './harness';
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
    `INSERT INTO uts.device_sessions
       (account_id, client_class, device_label, platform, auth_time, amr, proven_auth_time)
     VALUES ($1, 'desktop', 'test device', 'linux', now() - make_interval(mins => $2), $3,
       now() - make_interval(mins => $2))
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
        issuer: 'https://idp.example.com',
        subjectPattern: 'repo:acme/app',
      })
    ).toEqual({ outcome: 'bot_user_not_found' });
  });

  it('fences bot-user create races against newer subject operations and revoking tombstones', async () => {
    const { orgId, admin } = await organization();
    const fencedBot = `bot-sa-${randomUUID()}`;
    const versionedAccount = identityStoreAccount(new IdentityStore(app), {
      orgs: async input => {
        const base = await authorityFixture.orgs(input);
        return base.outcome === 'ok' ? { ...base, authority_version: 5 } : base;
      },
      sso: authorityFixture.sso,
    });
    authorityFixture.member(fencedBot, orgId, 'member');
    await owner.query(
      `INSERT INTO uts.subject_operations (operation_id, operation, target, source_version, expires_at)
       VALUES ($1, 'membership_sync', $2, 6, now() + interval '7 days')`,
      [randomUUID(), fencedBot]
    );
    await expect(
      versionedAccount.createBotKey({ ...botKeyInput(admin, orgId).input, botUserId: fencedBot })
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    await expect(
      versionedAccount.createOidcPolicy(oidcPolicyInput(admin, orgId, fencedBot))
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });

    const tombstonedBot = `bot-sa-${randomUUID()}`;
    authorityFixture.member(tombstonedBot, orgId, 'member');
    await owner.query(
      `INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
       VALUES ($1, 'revoke', 'access_block', 1, $2)`,
      [tombstonedBot, randomUUID()]
    );
    expect(
      (await account.createBotKey({ ...botKeyInput(admin, orgId).input, botUserId: tombstonedBot }))
        .outcome
    ).toBe('bot_user_not_found');
    expect(
      (await account.createOidcPolicy(oidcPolicyInput(admin, orgId, tombstonedBot))).outcome
    ).toBe('bot_user_not_found');
  });

  function oidcPolicyInput(holder: Caller, orgId: string, botUserId: string) {
    return {
      environment,
      accountId: holder.accountId,
      grantId: holder.grantId,
      kid: holder.kid,
      orgId,
      botUserId,
      name: 'ci',
      issuer: 'https://idp.example.com',
      subjectPattern: 'repo:acme/app',
    } as const;
  }

  it('requires a fresh Tier B gate and records a consumed pass, audit events and notice', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    authorityFixture.member(botUserId, orgId, 'member');

    const stale = await webSession({ accountId: admin.accountId, minutesAgo: 30 });
    expect(await account.createOidcPolicy(oidcPolicyInput(stale, orgId, botUserId))).toEqual({
      outcome: 'gate_required',
    });
    const existing = await owner.query('SELECT 1 FROM uts.oidc_trust_policies WHERE org_id = $1', [
      orgId,
    ]);
    expect(existing.rowCount).toBe(0);
    const refused = await auditRows(admin.accountId);
    expect(refused.map(row => row.type)).toEqual(['ai.kilo.uts.gate.refused']);
    expect(refused[0]?.event.data.attributes).toMatchObject({
      action: 'oidc_policy_create',
      tier: 'b',
      clientId: 'kilo-web',
    });

    const result = await account.createOidcPolicy(oidcPolicyInput(admin, orgId, botUserId));
    expect(result.outcome).toBe('created');
    if (result.outcome !== 'created') return;
    const stored = await owner.query(
      `SELECT policy.created_by, policy.status, policy.issuer, pass.action, pass.status AS pass_status,
              pass.browser_session_id
       FROM uts.oidc_trust_policies AS policy
       JOIN uts.gate_passes AS pass ON pass.id = policy.gate_pass_id
       WHERE policy.id = $1`,
      [result.policy.id]
    );
    expect(stored.rows).toEqual([
      {
        created_by: admin.accountId,
        status: 'active',
        issuer: 'https://idp.example.com',
        action: 'oidc_policy_create',
        pass_status: 'consumed',
        browser_session_id: admin.browserSessionId,
      },
    ]);
    const rows = await auditRows(admin.accountId);
    expect(rows.map(row => row.type)).toEqual([
      'ai.kilo.uts.gate.refused',
      'ai.kilo.uts.oidc_policy.created',
    ]);
    expect(rows[1]?.event.data.attributes).toMatchObject({
      policyId: result.policy.id,
      org: orgId,
      botUserId,
      grantId: admin.grantId,
      clientId: 'kilo-web',
    });
    const noticeRows = await owner.query(
      'SELECT kind, details FROM uts.notices WHERE account_id = $1',
      [admin.accountId]
    );
    expect(noticeRows.rows).toEqual([
      {
        kind: 'credential_created',
        details: { credential: 'oidc_policy', policyId: result.policy.id, org: orgId },
      },
    ]);

    const revoke = { environment, ...admin, orgId, policyId: result.policy.id } as const;
    const first = await account.revokeOidcPolicy(revoke);
    expect(first).toMatchObject({
      outcome: 'revoked',
      feedEntries: [{ kind: 'grant', id: result.policy.id, revokedBefore: null }],
    });
    // A retry after an unconfirmed publish gets the committed entry again.
    expect(await account.revokeOidcPolicy(revoke)).toEqual({
      outcome: 'already_revoked',
      feedEntries: first.feedEntries,
    });
    expect(await account.revokeOidcPolicy({ ...revoke, policyId: randomUUID() })).toEqual({
      outcome: 'not_found',
      feedEntries: [],
    });
    const otherOrg = await organization();
    expect(
      await account.revokeOidcPolicy({
        environment,
        ...otherOrg.admin,
        orgId: otherOrg.orgId,
        policyId: result.policy.id,
      })
    ).toEqual({ outcome: 'not_found', feedEntries: [] });
    const revoked = await owner.query(
      `SELECT status, revoked_by, revoked_at IS NOT NULL AS has_revoked_at
       FROM uts.oidc_trust_policies WHERE id = $1`,
      [result.policy.id]
    );
    expect(revoked.rows).toEqual([
      { status: 'revoked', revoked_by: admin.accountId, has_revoked_at: true },
    ]);
    const revokedAudit = await auditRows(admin.accountId);
    expect(revokedAudit.map(row => row.type)).toEqual([
      'ai.kilo.uts.gate.refused',
      'ai.kilo.uts.oidc_policy.created',
      'ai.kilo.uts.oidc_policy.revoked',
    ]);
    expect(revokedAudit[2]?.event.data.attributes).toMatchObject({
      policyId: result.policy.id,
      org: orgId,
      reason: 'org_admin_revoke',
    });
    const feed = await owner.query(
      `SELECT kind, extract(epoch FROM (feed_expires_at - revoked_at))::int AS seconds
       FROM uts.revocations WHERE subject_id = $1`,
      [result.policy.id]
    );
    expect(feed.rows).toEqual([{ kind: 'grant', seconds: 1200 }]);
  });

  it('rejects an 11th active OIDC trust policy and rolls back its consumed gate pass', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    authorityFixture.member(botUserId, orgId, 'member');
    for (let index = 0; index < 10; index += 1) {
      const created = await account.createOidcPolicy({
        ...oidcPolicyInput(admin, orgId, botUserId),
        name: `ci-${index}`,
      });
      expect(created.outcome).toBe('created');
    }

    const snapshot = async () => {
      const [policies, passes, audits, notices] = await Promise.all([
        owner.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM uts.oidc_trust_policies WHERE org_id = $1',
          [orgId]
        ),
        owner.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM uts.gate_passes WHERE account_id = $1 AND action = 'oidc_policy_create'",
          [admin.accountId]
        ),
        owner.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM uts.audit_events WHERE account_id = $1',
          [admin.accountId]
        ),
        owner.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM uts.notices WHERE account_id = $1',
          [admin.accountId]
        ),
      ]);
      return {
        policies: policies.rows[0]?.count,
        passes: passes.rows[0]?.count,
        audits: audits.rows[0]?.count,
        notices: notices.rows[0]?.count,
      };
    };

    const before = await snapshot();
    expect(before.policies).toBe('10');

    const refused = await account.createOidcPolicy({
      ...oidcPolicyInput(admin, orgId, botUserId),
      name: 'ci-10',
    });

    expect(refused).toEqual({
      outcome: 'invalid_request',
      message: 'Maximum of 10 active OIDC trust policies per service account reached',
    });
    expect(await snapshot()).toEqual(before);
  });

  it('caps OIDC policy creates per organization and hour, counting revoked ones', async () => {
    const { orgId, admin } = await organization();
    const bots = [`bot-sa-${randomUUID()}`, `bot-sa-${randomUUID()}`];
    for (const bot of bots) authorityFixture.member(bot, orgId, 'member');
    for (let index = 0; index < 20; index += 1) {
      const created = await account.createOidcPolicy(
        oidcPolicyInput(admin, orgId, bots[index % 2]!)
      );
      if (created.outcome !== 'created')
        throw new Error(`expected created, got ${created.outcome}`);
      const revoked = await account.revokeOidcPolicy({
        environment,
        ...admin,
        orgId,
        policyId: created.policy.id,
      });
      expect(revoked.outcome).toBe('revoked');
    }
    const passes = async () =>
      (
        await owner.query(
          "SELECT 1 FROM uts.gate_passes WHERE account_id = $1 AND action = 'oidc_policy_create'",
          [admin.accountId]
        )
      ).rowCount;
    expect(await passes()).toBe(20);
    expect(await account.createOidcPolicy(oidcPolicyInput(admin, orgId, bots[0]!))).toEqual({
      outcome: 'rate_limited',
    });
    expect(await passes()).toBe(20);

    // Another organization keeps its own count, and rows older than an hour leave it.
    const other = await organization();
    authorityFixture.member(bots[0]!, other.orgId, 'member');
    expect(
      (await account.createOidcPolicy(oidcPolicyInput(other.admin, other.orgId, bots[0]!))).outcome
    ).toBe('created');
    await owner.query(
      `UPDATE uts.oidc_trust_policies SET created_at = created_at - interval '61 minutes'
       WHERE org_id = $1`,
      [orgId]
    );
    expect((await account.createOidcPolicy(oidcPolicyInput(admin, orgId, bots[0]!))).outcome).toBe(
      'created'
    );
  });

  /** `count` active policies of `orgId` created just now, for `botUserId` or a bot each. */
  async function insertOidcPolicies(
    holder: Caller,
    orgId: string,
    count: number,
    botUserId: string | null = null
  ) {
    await owner.query(
      `INSERT INTO uts.oidc_trust_policies
         (org_id, bot_user_id, name, issuer, subject_pattern, created_by)
       SELECT $1, coalesce($2::text, 'bot-sa-' || gen_random_uuid()::text), 'bulk',
         'https://idp.example.com', 'repo:acme/app', $3
       FROM generate_series(1, $4::integer)`,
      [orgId, botUserId, holder.accountId, count]
    );
  }

  /**
   * Runs two creates on their own connections while the test holds the policy lock of `lockKey`,
   * releases it once both wait there, and answers their sorted outcomes.
   */
  async function createTogether(
    lockKey: string,
    inputs: readonly [
      Parameters<AccountStore['createOidcPolicy']>[0],
      Parameters<AccountStore['createOidcPolicy']>[0],
    ]
  ) {
    const connections = [await secondConnection(), await secondConnection()] as const;
    const holder = await db.connect('uts_app_a');
    try {
      await holder.query('BEGIN');
      await holder.query("SELECT pg_advisory_xact_lock(hashtext('oidc_policy:' || $1::text))", [
        lockKey,
      ]);
      const creates = Promise.all([
        connections[0].account.createOidcPolicy(inputs[0]),
        connections[1].account.createOidcPolicy(inputs[1]),
      ]);
      // A failed wait below must not leave this rejection unhandled.
      creates.catch(() => undefined);
      await waitUntilBlocked(connections[0].pid);
      await waitUntilBlocked(connections[1].pid);
      await holder.query('COMMIT');
      return (await creates).map(result => result.outcome).sort();
    } finally {
      await Promise.all([holder.end(), ...connections.map(({ client }) => client.end())]);
    }
  }

  it('holds the hourly organization cap under concurrent creates for two service accounts', async () => {
    const { orgId, admin } = await organization();
    // Two admins, so no lock on a shared session orders the creates.
    const other = await webSession();
    await membership(orgId, other.accountId, 'admin');
    const bots = [`bot-sa-${randomUUID()}`, `bot-sa-${randomUUID()}`] as const;
    for (const bot of bots) authorityFixture.member(bot, orgId, 'member');
    await insertOidcPolicies(admin, orgId, 19);

    expect(
      await createTogether(orgId, [
        oidcPolicyInput(admin, orgId, bots[0]),
        oidcPolicyInput(other, orgId, bots[1]),
      ])
    ).toEqual(['created', 'rate_limited']);
  });

  it('holds the active-policy cap of one service account under concurrent creates in two organizations', async () => {
    const first = await organization();
    const second = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    for (const { orgId } of [first, second]) authorityFixture.member(botUserId, orgId, 'member');
    await insertOidcPolicies(first.admin, first.orgId, 9, botUserId);

    expect(
      await createTogether(botUserId, [
        oidcPolicyInput(first.admin, first.orgId, botUserId),
        oidcPolicyInput(second.admin, second.orgId, botUserId),
      ])
    ).toEqual(['created', 'invalid_request']);
    const { rows } = await owner.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM uts.oidc_trust_policies
       WHERE bot_user_id = $1 AND status = 'active'`,
      [botUserId]
    );
    expect(rows).toEqual([{ count: 10 }]);
  });

  it('audits a workload mint only once it is signed, and the refusal of a verified token', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    authorityFixture.member(botUserId, orgId, 'member');
    const created = await account.createOidcPolicy(oidcPolicyInput(admin, orgId, botUserId));
    if (created.outcome !== 'created') throw new Error(`expected created, got ${created.outcome}`);

    const issuer = 'https://idp.example.com';
    const utsIssuer = 'https://uts.example.com';
    const { privateKey, publicKey } = await generateKeyPair('ES384', { extractable: true });
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', use: 'sig', alg: 'ES384' };
    const fetchImpl: typeof fetch = async input =>
      (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).includes(
        '/.well-known/'
      )
        ? Response.json({ issuer, jwks_uri: `${issuer}/jwks` })
        : Response.json({ keys: [jwk] });
    const exchange = async (subject: string, signInferenceToken: SignWorkloadInferenceToken) =>
      await exchangeWorkloadOidcToken({
        store: new IdentityStore(app),
        utsIssuer,
        environment,
        request: {
          subjectToken: await new SignJWT({})
            .setProtectedHeader({ alg: 'ES384', kid: 'k1' })
            .setIssuer(issuer)
            .setSubject(subject)
            .setAudience(utsIssuer)
            .setJti(randomUUID())
            .setIssuedAt()
            .setExpirationTime('5m')
            .sign(privateKey),
          subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
          serviceAccountId: botUserId,
        },
        signInferenceToken,
        isServiceAccountActive: async () => 'active',
        fetchImpl,
      });

    clearOidcJwksCache();
    clearOidcPolicyTouchCache();
    expect(await exchange('repo:acme/app', async () => ({ status: 'unavailable' }))).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
    });
    expect(await auditRows(botUserId)).toEqual([]);

    let tokenId = '';
    expect(
      await exchange('repo:acme/app', async claims => {
        tokenId = claims.jti;
        return { status: 'signed', token: 'signed-token' };
      })
    ).toMatchObject({ ok: true, accessToken: 'signed-token' });
    expect(
      await exchange('repo:evil/app', async () => ({ status: 'signed', token: 'never' }))
    ).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    clearOidcJwksCache();

    const rows = await auditRows(botUserId);
    expect(rows.map(row => row.type)).toEqual([
      'ai.kilo.uts.token.issued',
      'ai.kilo.uts.token.denied',
    ]);
    const shared = {
      grantType: 'token_exchange',
      policyId: created.policy.id,
      org: orgId,
      botUserId,
      issuer,
      scopes: ['kilo-gateway:inference'],
    };
    const subjectRef = (subject: string) => `sha256:${sha256(subject).toString('base64url')}`;
    expect(rows[0]?.event.data.attributes).toMatchObject({
      ...shared,
      tokenRefs: [tokenId],
      externalSubjectRef: subjectRef('repo:acme/app'),
      externalTokenRef: expect.stringMatching(/^sha256:/),
    });
    expect(rows[1]?.event.data.attributes).toMatchObject({
      ...shared,
      reason: 'subject_mismatch',
      externalSubjectRef: subjectRef('repo:evil/app'),
    });
  });

  it('enforces the fresh gate and lifecycle evidence at the database layer', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    const direct = await db.connect('uts_app_b');
    try {
      const insertWithoutPass = () =>
        direct.query(
          `INSERT INTO uts.oidc_trust_policies
             (org_id, bot_user_id, name, issuer, subject_pattern, created_by)
           VALUES ($1, $2, 'ci', 'https://idp.example.com', 'repo:acme/app', $3)`,
          [orgId, botUserId, admin.accountId]
        );
      // The fresh-gate trigger rejects the INSERT itself, before any deferred lifecycle check.
      await direct.query('BEGIN');
      try {
        expect(await sqlStateOf(insertWithoutPass)).toBe('23514');
      } finally {
        await direct.query('ROLLBACK').catch(() => undefined);
      }

      // Valid pass and row still fail at COMMIT when the deferred evidence is missing.
      await direct.query('BEGIN');
      try {
        const pass = await direct.query<{ id: string }>(
          `INSERT INTO uts.gate_passes (account_id, browser_session_id, tier, action, satisfied_by,
             expires_at, status, consumed_at)
           VALUES ($1, $2, 'b', 'oidc_policy_create', '{recent_sign_in}',
             now() + interval '10 minutes', 'consumed', now())
           RETURNING id`,
          [admin.accountId, admin.browserSessionId]
        );
        await direct.query(
          `INSERT INTO uts.oidc_trust_policies
             (org_id, bot_user_id, name, issuer, subject_pattern, created_by, gate_pass_id)
           VALUES ($1, $2, 'ci', 'https://idp.example.com', 'repo:acme/app', $3, $4)`,
          [orgId, botUserId, admin.accountId, pass.rows[0]?.id]
        );
        expect(await sqlStateOf(() => direct.query('COMMIT'))).toBe('23514');
      } finally {
        await direct.query('ROLLBACK').catch(() => undefined);
      }
    } finally {
      await direct.end();
    }
  });

  it('lets another organization admin revoke an OIDC trust policy', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    authorityFixture.member(botUserId, orgId, 'member');
    const created = await account.createOidcPolicy(oidcPolicyInput(admin, orgId, botUserId));
    if (created.outcome !== 'created') throw new Error(`expected created, got ${created.outcome}`);
    const revoker = await webSession();
    await membership(orgId, revoker.accountId, 'admin');

    expect(
      await account.revokeOidcPolicy({
        environment,
        ...revoker,
        orgId,
        policyId: created.policy.id,
      })
    ).toMatchObject({
      outcome: 'revoked',
      feedEntries: [expect.objectContaining({ kind: 'grant', id: created.policy.id })],
    });
    const revoked = await owner.query(
      'SELECT status, revoked_by FROM uts.oidc_trust_policies WHERE id = $1',
      [created.policy.id]
    );
    expect(revoked.rows).toEqual([{ status: 'revoked', revoked_by: revoker.accountId }]);
    const rows = await auditRows(revoker.accountId);
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.oidc_policy.revoked']);
    const feed = await owner.query('SELECT kind FROM uts.revocations WHERE subject_id = $1', [
      created.policy.id,
    ]);
    expect(feed.rows).toEqual([{ kind: 'grant' }]);
  });

  it('checks session and gate before validating OIDC policy input', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    const stale = await webSession({ accountId: admin.accountId, minutesAgo: 30 });
    const invalid = { ...oidcPolicyInput(stale, orgId, botUserId), issuer: 'http://not-https' };
    expect(await account.createOidcPolicy(invalid)).toEqual({ outcome: 'gate_required' });
    authorityFixture.member(botUserId, orgId, 'member');
    const fresh = await webSession({ accountId: admin.accountId });
    expect(
      await account.createOidcPolicy({
        ...oidcPolicyInput(fresh, orgId, botUserId),
        issuer: 'http://not-https',
      })
    ).toEqual({ outcome: 'invalid_request', message: 'OIDC issuer must be a public HTTPS URL' });
  });

  it('enforces OIDC revocation lifecycle evidence at the database layer', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    authorityFixture.member(botUserId, orgId, 'member');
    const created = await account.createOidcPolicy(oidcPolicyInput(admin, orgId, botUserId));
    if (created.outcome !== 'created') throw new Error(`expected created, got ${created.outcome}`);
    const revoker = await webSession();
    await membership(orgId, revoker.accountId, 'admin');
    const direct = await db.connect('uts_app_b');
    try {
      const recordRevocationAudit = async (accountId: string) => {
        const eventId = randomUUID();
        await direct.query(
          `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
           VALUES ($1, 'ai.kilo.uts.oidc_policy.revoked', $2, $3)`,
          [
            eventId,
            accountId,
            JSON.stringify({
              specversion: '1.0',
              id: eventId,
              source: 'kilo:uts:development',
              type: 'ai.kilo.uts.oidc_policy.revoked',
              time: new Date().toISOString(),
              datacontenttype: 'application/json',
              data: {
                classUid: 6003,
                activityId: 4,
                outcome: 'success',
                actor: { kind: 'user', id: accountId },
                attributes: {
                  policyId: created.policy.id,
                  org: orgId,
                  reason: 'org_admin_revoke',
                },
              },
            }),
          ]
        );
      };
      const attempt = async (options: {
        revokedAt?: 'now' | 'past';
        eventAccountId?: string;
        feedSeconds?: number;
      }) => {
        await direct.query('BEGIN');
        try {
          await direct.query(
            options.revokedAt === 'past'
              ? `UPDATE uts.oidc_trust_policies
                 SET status = 'revoked', revoked_at = now() - interval '1 minute', revoked_by = $2
                 WHERE id = $1`
              : `UPDATE uts.oidc_trust_policies
                 SET status = 'revoked', revoked_at = now(), revoked_by = $2
                 WHERE id = $1`,
            [created.policy.id, revoker.accountId]
          );
          if (options.eventAccountId !== undefined) {
            await recordRevocationAudit(options.eventAccountId);
          }
          if (options.feedSeconds !== undefined) {
            await direct.query(
              `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
               VALUES ('grant', $1, now() + make_interval(secs => $2))`,
              [created.policy.id, options.feedSeconds]
            );
          }
          expect(await sqlStateOf(() => direct.query('COMMIT'))).toBe('23514');
        } finally {
          await direct.query('ROLLBACK').catch(() => undefined);
        }
      };

      // Missing revocation audit event.
      await attempt({ feedSeconds: 1200 });
      // Revocation audit attributed to the creator instead of the revoking admin.
      await attempt({ eventAccountId: admin.accountId, feedSeconds: 1200 });
      // Missing revocation feed entry.
      await attempt({ eventAccountId: revoker.accountId });
      // Feed entry shorter than the 15-minute minimum (but long enough for the table shape check).
      await attempt({ eventAccountId: revoker.accountId, feedSeconds: 720 });
      // Revocation stamped before now().
      await attempt({ revokedAt: 'past', eventAccountId: revoker.accountId, feedSeconds: 1200 });
    } finally {
      await direct.end();
    }
  });

  it('allows only forward last_used_at updates and exercises the live trigger', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    authorityFixture.member(botUserId, orgId, 'member');
    const created = await account.createOidcPolicy(oidcPolicyInput(admin, orgId, botUserId));
    if (created.outcome !== 'created') throw new Error(`expected created, got ${created.outcome}`);
    const policyId = created.policy.id;

    clearOidcPolicyTouchCache();
    expect(await touchOidcPolicyLastUsed(new IdentityStore(app), policyId)).toBe(true);
    const touched = await owner.query<{ last_used_at: Date | null }>(
      'SELECT last_used_at FROM uts.oidc_trust_policies WHERE id = $1',
      [policyId]
    );
    expect(touched.rows[0]?.last_used_at).not.toBeNull();

    await owner.query(
      `UPDATE uts.oidc_trust_policies
       SET created_at = now() - interval '3 hours', last_used_at = now() - interval '2 hours'
       WHERE id = $1`,
      [policyId]
    );
    clearOidcPolicyTouchCache();
    expect(await touchOidcPolicyLastUsed(new IdentityStore(app), policyId)).toBe(true);
    const touchedAgain = await owner.query<{ advanced: boolean }>(
      `SELECT last_used_at > now() - interval '2 hours' AS advanced
       FROM uts.oidc_trust_policies WHERE id = $1`,
      [policyId]
    );
    expect(touchedAgain.rows[0]?.advanced).toBe(true);

    expect(
      await sqlStateOf(() =>
        app.query(
          `UPDATE uts.oidc_trust_policies
           SET last_used_at = now() - interval '1 hour'
           WHERE id = $1`,
          [policyId]
        )
      )
    ).toBe('23514');
  });

  it('rejects last_used_at updates on a revoked OIDC policy and leaves the value unchanged', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    authorityFixture.member(botUserId, orgId, 'member');

    const revokedPolicy = async (previouslyTouched: boolean) => {
      const created = await account.createOidcPolicy(oidcPolicyInput(admin, orgId, botUserId));
      if (created.outcome !== 'created')
        throw new Error(`expected created, got ${created.outcome}`);
      const policyId = created.policy.id;
      if (previouslyTouched) {
        await owner.query(
          `UPDATE uts.oidc_trust_policies
           SET created_at = now() - interval '3 hours', last_used_at = now() - interval '2 hours'
           WHERE id = $1`,
          [policyId]
        );
      }
      expect(
        await account.revokeOidcPolicy({ environment, ...admin, orgId, policyId })
      ).toMatchObject({ outcome: 'revoked' });
      return policyId;
    };

    const lastUsedAt = async (policyId: string) => {
      const result = await owner.query<{ last_used_at: Date | null }>(
        'SELECT last_used_at FROM uts.oidc_trust_policies WHERE id = $1',
        [policyId]
      );
      return result.rows[0]?.last_used_at ?? null;
    };

    for (const previouslyTouched of [false, true]) {
      const policyId = await revokedPolicy(previouslyTouched);
      const before = await lastUsedAt(policyId);
      if (previouslyTouched) expect(before).not.toBeNull();

      expect(
        await sqlStateOf(() =>
          app.query('UPDATE uts.oidc_trust_policies SET last_used_at = now() WHERE id = $1', [
            policyId,
          ])
        )
      ).toBe('23514');
      expect(await lastUsedAt(policyId)).toEqual(before);

      clearOidcPolicyTouchCache();
      expect(await touchOidcPolicyLastUsed(new IdentityStore(app), policyId)).toBe(false);
      expect(await lastUsedAt(policyId)).toEqual(before);
    }
  });

  it('rejects OIDC creation evidence for another account or credential kind', async () => {
    const { orgId, admin } = await organization();
    const botUserId = `bot-sa-${randomUUID()}`;
    const other = await insertAccount(owner);
    const direct = await db.connect('uts_app_b');
    try {
      const attempt = async (evidence: { accountId: string; credential: string }) => {
        await direct.query('BEGIN');
        try {
          const pass = await direct.query<{ id: string }>(
            `INSERT INTO uts.gate_passes (account_id, browser_session_id, tier, action, satisfied_by,
               expires_at, status, consumed_at)
             VALUES ($1, $2, 'b', 'oidc_policy_create', '{recent_sign_in}',
               now() + interval '10 minutes', 'consumed', now())
             RETURNING id`,
            [admin.accountId, admin.browserSessionId]
          );
          const policy = await direct.query<{ id: string }>(
            `INSERT INTO uts.oidc_trust_policies
               (org_id, bot_user_id, name, issuer, subject_pattern, created_by, gate_pass_id)
             VALUES ($1, $2, 'ci', 'https://idp.example.com', 'repo:acme/app', $3, $4)
             RETURNING id`,
            [orgId, botUserId, admin.accountId, pass.rows[0]?.id]
          );
          const policyId = policy.rows[0]?.id;
          const eventId = randomUUID();
          await direct.query(
            `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
             VALUES ($1, $2, $3, $4)`,
            [
              eventId,
              'ai.kilo.uts.oidc_policy.created',
              evidence.accountId,
              JSON.stringify({
                specversion: '1.0',
                id: eventId,
                source: 'kilo:uts:development',
                type: 'ai.kilo.uts.oidc_policy.created',
                time: new Date().toISOString(),
                datacontenttype: 'application/json',
                data: {
                  classUid: 6003,
                  activityId: 1,
                  outcome: 'success',
                  actor: { kind: 'user', id: evidence.accountId },
                  attributes: { policyId, org: orgId },
                },
              }),
            ]
          );
          await direct.query(
            `INSERT INTO uts.notices (account_id, kind, audit_event_id, details)
             VALUES ($1, 'credential_created', $2, $3::jsonb)`,
            [
              evidence.accountId,
              eventId,
              JSON.stringify({ credential: evidence.credential, policyId, org: orgId }),
            ]
          );
          expect(await sqlStateOf(() => direct.query('COMMIT'))).toBe('23514');
        } finally {
          await direct.query('ROLLBACK').catch(() => undefined);
        }
      };
      // Otherwise valid evidence recorded for a different account.
      await attempt({ accountId: other, credential: 'oidc_policy' });
      // Evidence for the creator, but with another credential discriminator.
      await attempt({ accountId: admin.accountId, credential: 'bot_key' });
    } finally {
      await direct.end();
    }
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

  it('looks up a service account key only while the service account may act', async () => {
    const { orgId, admin } = await organization();
    const pats = new IdentityStore(patLogin);
    const keyFor = async (bot: string) => {
      authorityFixture.member(bot, orgId, 'member');
      const { token, input } = botKeyInput(admin, orgId);
      expect((await account.createBotKey({ ...input, botUserId: bot })).outcome).toBe('created');
      return () => lookupBotKey(pats, sha256(token));
    };
    const tombstone = (bot: string, operation: string, reason: string | null, version: number) =>
      owner.query(
        `INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [bot, operation, reason, version, randomUUID()]
      );

    const blocked = `bot-sa-${randomUUID()}`;
    const blockedKey = await keyFor(blocked);
    expect(await blockedKey()).toMatchObject({ bot_user_id: blocked });
    await tombstone(blocked, 'revoke', 'access_block', 5);
    expect(await blockedKey()).toBeNull();
    await tombstone(blocked, 'unblock', null, 6);
    expect(await blockedKey()).toMatchObject({ bot_user_id: blocked });
    await owner.query(
      `INSERT INTO uts.accounts (id, primary_email, status, blocked_at) VALUES ($1, $2, 'blocked', now())`,
      [blocked, `${blocked}@example.test`]
    );
    expect(await blockedKey()).toBeNull();

    const deleted = `bot-sa-${randomUUID()}`;
    const deletedKey = await keyFor(deleted);
    await tombstone(deleted, 'revoke', 'account_deleted', 5);
    await tombstone(deleted, 'unblock', null, 6);
    expect(await deletedKey()).toBeNull();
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

  it('denies a non-admin before reading the SSO authority of a required organization', async () => {
    const orgId = randomUUID();
    const admin = await webSession();
    const member = await webSession();
    await membership(orgId, admin.accountId, 'admin', 'required');
    await membership(orgId, member.accountId, 'member');
    let ssoCalls = 0;
    const retrying = identityStoreAccount(new IdentityStore(app), {
      orgs: authorityFixture.orgs,
      sso: async () => {
        ssoCalls += 1;
        return { outcome: 'retry' as const };
      },
    });
    expect(await retrying.listBotKeys({ ...member, orgId })).toEqual({
      outcome: 'not_org_admin',
    });
    expect((await retrying.createBotKey(botKeyInput(member, orgId).input)).outcome).toBe(
      'not_org_admin'
    );
    expect(ssoCalls).toBe(0);
    expect(await retrying.listBotKeys({ ...admin, orgId })).toEqual({ outcome: 'unavailable' });
    const throwing = identityStoreAccount(new IdentityStore(app), {
      orgs: authorityFixture.orgs,
      sso: async () => {
        throw new Error('sso authority read failed');
      },
    });
    expect(await throwing.listBotKeys({ ...member, orgId })).toEqual({ outcome: 'not_org_admin' });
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
       sso_connection_id, sso_organization_id, proven_auth_time)
     VALUES ($1, $2, now() - make_interval(mins => $3::integer), $4::uts.auth_method[],
       now() + interval '14 days', now() + interval '30 days', $5, CASE WHEN $6::boolean THEN now() END,
       CASE WHEN $6::boolean THEN now() - make_interval(mins => $3::integer) END,
       CASE WHEN $6::boolean THEN $4::uts.auth_method[] END, $7, $8,
       now() - make_interval(mins => $3::integer))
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

  it('mints PAT and org bot key after passkey step-up on a fresh silent SSO session (proven_auth_time IS NULL)', async () => {
    const web = await webSession({ minutesAgo: 1 });
    const orgId = randomUUID();
    await membership(orgId, web.accountId, 'owner');
    // Simulate a WorkOS SAML2 / silent provider sign-in within the 10-minute auth_time window:
    // auth_time is recent, proven_auth_time is NULL.
    await owner.query(`UPDATE uts.browser_sessions SET proven_auth_time = NULL WHERE id = $1`, [
      web.browserSessionId,
    ]);
    expect((await account.createPat(patInput(web).input)).outcome).toBe('gate_required');
    expect((await account.createBotKey(botKeyInput(web, orgId).input)).outcome).toBe(
      'gate_required'
    );

    const passkey = await owner.query<{ id: string }>(
      `INSERT INTO uts.passkey_credentials (account_id, credential_id, public_key, backup_eligible,
         backed_up, rp_id, name, added_at, user_handle, gate_pass_id)
       VALUES ($1, $2, $3, false, false, 'app.kilo.ai', 'work-key', now() - interval '30 days', $4, $5)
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
    expect((await account.createBotKey(botKeyInput(web, orgId).input)).outcome).toBe('created');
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
      sso_connection_id: 'conn_workos_pat_1',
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
      sso_connection_id: 'conn_workos_pat_1',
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
      sso_connection_id: null,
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
           VALUES ($1, 'bad-half-sso', $2, 'abcd', 'kilo-gateway', 'kilo-gateway:inference',
             '{kilo-gateway:inference}', NULL, 'org_workos_1', NULL, $3, now() + interval '30 days')`,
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

describe('personal PAT SSO provenance from refresh grants', () => {
  const sso = { organization: 'org_workos_device_pat', connection: 'conn_workos_device_pat' };

  async function setRefreshGrantSso(
    holder: Session,
    selected: { organization: string; connection: string }
  ) {
    await owner.query(
      `UPDATE uts.refresh_grants
       SET selected_sso_organization = $2, selected_sso_connection = $3,
         selected_sso_activation = $4
       WHERE id = $1`,
      [holder.grantId, selected.organization, selected.connection, randomUUID()]
    );
  }

  async function insertPersonalPatAsApp(
    holder: Session,
    provenance: { organization: string; connection: string }
  ) {
    await app.query('BEGIN');
    try {
      const pass = await app.query<{ id: string }>(
        `INSERT INTO uts.gate_passes (account_id, device_session_id, tier, action, satisfied_by,
           expires_at, status, consumed_at)
         VALUES ($1, $2, 'b', 'pat_create', '{recent_sign_in}', now() + interval '10 minutes',
           'consumed', now())
         RETURNING id`,
        [holder.accountId, holder.deviceSessionId]
      );
      const pat = await app.query<{
        id: string;
        org_id: string | null;
        sso_organization_id: string;
      }>(
        `INSERT INTO uts.personal_access_tokens
           (account_id, name, token_hash, last_four, audience, scope, scopes, org_id,
            sso_organization_id, sso_connection_id, gate_pass_id, expires_at)
         VALUES ($1, 'device-sso', $2, 'abcd', 'kilo-gateway', 'kilo-gateway:inference',
           '{kilo-gateway:inference}', NULL, $3, $4, $5, now() + interval '30 days')
         RETURNING id, org_id, sso_organization_id`,
        [
          holder.accountId,
          randomBytes(32),
          provenance.organization,
          provenance.connection,
          pass.rows[0].id,
        ]
      );
      await app.query('ROLLBACK');
      return pat.rows[0];
    } catch (err) {
      await app.query('ROLLBACK');
      throw err;
    }
  }

  it('accepts an active matching refresh grant on the gate pass device session', async () => {
    const holder = await session();
    await setRefreshGrantSso(holder, sso);

    const row = await insertPersonalPatAsApp(holder, sso);
    expect(row).toMatchObject({ org_id: null, sso_organization_id: sso.organization });
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('rejects a revoked matching refresh grant on the gate pass device session', async () => {
    const holder = await session();
    await setRefreshGrantSso(holder, sso);
    await owner.query(
      `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(),
         revoke_reason = 'user_revoke'
       WHERE id = $1`,
      [holder.grantId]
    );

    expect(await sqlStateOf(() => insertPersonalPatAsApp(holder, sso))).toBe('23514');
  });

  it('rejects an active refresh grant with a mismatched organization or connection', async () => {
    const wrongOrganization = await session();
    await setRefreshGrantSso(wrongOrganization, {
      organization: 'org_workos_device_pat_other',
      connection: sso.connection,
    });
    expect(await sqlStateOf(() => insertPersonalPatAsApp(wrongOrganization, sso))).toBe('23514');

    const wrongConnection = await session();
    await setRefreshGrantSso(wrongConnection, {
      organization: sso.organization,
      connection: 'conn_workos_device_pat_other',
    });
    expect(await sqlStateOf(() => insertPersonalPatAsApp(wrongConnection, sso))).toBe('23514');
  });
});
