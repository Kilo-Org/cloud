import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import {
  UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
  UTS_ENDPOINTS,
  UTS_GRANT_TYPES,
  UTS_KEYS_REVOKE_KID_SCOPE,
  tokenKid,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createPat } from '../../src/account/credential-writes';
import { maintainRows } from '../../src/audit/outbox';
import { IdentityStore } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import { type DeviceContext, type GrantStore, identityStoreGrants } from '../../src/grants/store';
import { freshGateStepUp, organizationEligibility } from '../../src/signin/device/store';
import { openBrowserTierAGatePass } from '../../src/signin/gates-store';
import { checkUserCode, clientNetwork } from '../../src/signin/rate-store';
import {
  type DeviceExchangeInput,
  type DeviceExchangeResult,
  type NetworkContext,
  type SignInStore,
  type RegistrationInput,
  identityStoreSignIn,
} from '../../src/signin/store';
import { memoizeSsoAuthority, resetSsoAuthorityCache } from '../../src/sso-authority/cache';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import { type TicketStore, identityStoreTickets } from '../../src/tickets/store';
import { identityStoreThirdParty } from '../../src/third-party/store';
import { mintBrowserToken } from '../../src/token/browser-store';
import { accessTokenClaims } from '../../src/token/mint';
import {
  TestDatabase,
  insertAccount,
  insertDeviceSession,
  insertGatePass,
  proofOf,
  sqlStateOf,
  waitForLockWaiters,
} from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

/**
 * The sign-in, device-grant and ticket functions (migration 0008) through the Worker's own
 * statements (`src/signin/store.ts`, `src/tickets/store.ts`), run as the app login. The Worker
 * verifies WebAuthn signatures before these statements; here the passkey rows are fixtures and
 * the statements see the counter values a verified assertion would carry. Fixtures the gate and
 * sign-in slices write (accounts, sessions of other methods, gate passes) are inserted as the
 * owner.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let signIn: SignInStore;
let grants: GrantStore;
let tickets: TicketStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  const store = new IdentityStore(app);
  signIn = identityStoreSignIn(store, authorityFixture.sso, {
    freshOrgs: authorityFixture.orgs,
  });
  grants = identityStoreGrants(store, authorityFixture.ports);
  tickets = identityStoreTickets(store, authorityFixture.ports);
});
afterAll(() => db.drop());

const environment = 'development';
const RP_ID = 'localhost';
/** The issuer config the claim builder reads; the sign-in paths use only its issuer and switch. */
const claimConfig: UtsConfig = {
  environment,
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: RP_ID, origins: ['http://localhost:3000'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const token = () => randomBytes(32).toString('base64url');
const network: NetworkContext = {
  userAgent: 'test browser',
  clientIp: '192.0.2.10',
  asn: 64500,
  country: 'DE',
  city: 'Berlin',
};
const device: DeviceContext = {
  label: 'Kilo CLI',
  platform: 'linux',
  clientIp: '198.51.100.7',
  asn: 64501,
  country: 'FR',
  city: 'Paris',
};

const AuditRowSchema = z.object({ event_type: z.string(), event: z.unknown() });

/** The audit rows of one account, oldest first, each checked against the audit contract. */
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

async function auditTypes(accountId: string): Promise<string[]> {
  return (await auditRows(accountId)).map(row => row.type);
}

async function eventsText(accountId: string): Promise<string> {
  const result = await owner.query<{ text: string }>(
    `SELECT coalesce(string_agg(event::text, ' '), '') AS text FROM uts.audit_events WHERE account_id = $1`,
    [accountId]
  );
  return result.rows[0].text;
}

/** A browser session of another, proven sign-in method, `authMinutesAgo` after its sign-in. */
async function browserSession(accountId: string, authMinutesAgo = 0) {
  const value = token();
  const result = await owner.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at,
       expires_at, proven_auth_time)
     VALUES ($1, $2, now() - make_interval(mins => $3), '{oauth}', now() + interval '14 days',
             now() + interval '29 days', now() - make_interval(mins => $3))
     RETURNING id`,
    [accountId, sha256(value), authMinutesAgo]
  );
  return { value, hash: sha256(value), id: result.rows[0].id };
}

/** An SSO browser session that carries a BFF handle, as the Web exchange leaves it. */
async function handleBrowserSession(accountId: string) {
  const value = token();
  const handleHash = sha256(`handle:${value}`);
  const result = await owner.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at,
       expires_at, handle_hash, handle_issued_at, handle_auth_time, handle_amr)
     VALUES ($1, $2, now(), '{sso}', now() + interval '14 days', now() + interval '29 days',
             $3, now(), now() - interval '30 minutes', '{sso}')
     RETURNING id`,
    [accountId, sha256(value), handleHash]
  );
  return { value, hash: sha256(value), handleHash, id: result.rows[0].id };
}

/**
 * A stored passkey of `accountId` with signature counter `count`, added under a pass of
 * `sessionId` when given: a synced (backup-eligible, backed-up) one unless `backupEligible` is
 * false.
 */
async function storedPasskey(
  accountId: string,
  count = 0,
  sessionId?: string,
  backupEligible = true
) {
  const credentialId = randomBytes(32);
  const userHandle = randomBytes(32);
  const result = await owner.query<{ id: string }>(
    `INSERT INTO uts.passkey_credentials
       (account_id, credential_id, public_key, sign_count, backup_eligible, backed_up, rp_id, name,
        user_handle, gate_pass_id, transports)
     VALUES ($1, $2, '\\x0102', $3, $7, $7, $4, 'laptop', $5, $6, '{internal,hybrid}')
     RETURNING id`,
    [
      accountId,
      credentialId,
      count,
      RP_ID,
      userHandle,
      await insertGatePass(owner, accountId, 'passkey_add', sessionId),
      backupEligible,
    ]
  );
  return { id: result.rows[0].id, credentialId, userHandle };
}

async function challenge(
  ceremony: 'registration' | 'sign_in' | 'step_up',
  sessionHash: Buffer | null = null,
  expectedSessionId?: string
) {
  const value = token();
  const result = await signIn.createChallenge({
    ceremony,
    challengeHash: sha256(value),
    rpId: RP_ID,
    sessionTokenHash: sessionHash,
    newUserHandle: ceremony === 'registration' ? randomBytes(32) : null,
    ...(expectedSessionId === undefined ? {} : { expectedSessionId }),
  });
  return { hash: sha256(value), result };
}

describe('browser sessions', () => {
  it('read a live session, and move its last sight at most once per 5 minutes', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    expect(await signIn.readSession(session.hash)).toMatchObject({
      sessionId: session.id,
      accountId,
      amr: ['oauth'],
    });
    await owner.query(
      `UPDATE uts.browser_sessions SET last_seen_at = now() - interval '6 minutes',
              idle_expires_at = now() + interval '13 days' WHERE id = $1`,
      [session.id]
    );
    await signIn.readSession(session.hash);
    const seen = await owner.query<{ recent: boolean }>(
      `SELECT last_seen_at > now() - interval '1 minute' AS recent FROM uts.browser_sessions WHERE id = $1`,
      [session.id]
    );
    expect(seen.rows[0].recent).toBe(true);
  });

  it('accepts an active membership for a non-SSO selected organization, and SSO proof when the policy requires it', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const session = await browserSession(accountId);
    const selected = (requireSso: boolean) => ({ organizationId: orgId, requireSso });
    expect(await signIn.readSession(session.hash, selected(false))).toBeNull();
    authorityFixture.member(accountId, orgId, 'member');
    expect(await signIn.readSession(session.hash, selected(false))).toMatchObject({
      sessionId: session.id,
      accountId,
    });
    expect(await signIn.readSession(session.hash, selected(true))).toBeNull();
    authorityFixture.policy(orgId, 'required');
    expect(await signIn.readSession(session.hash, selected(false))).toBeNull();
    authorityFixture.policy(orgId, 'off');
    authorityFixture.removeMember(accountId, orgId);
    expect(await signIn.readSession(session.hash, selected(false))).toBeNull();
  });

  it('read nothing for an unknown, revoked or expired session, or a blocked account', async () => {
    expect(await signIn.readSession(randomBytes(32))).toBeNull();
    const accountId = await insertAccount(owner);
    const revoked = await browserSession(accountId);
    await owner.query(
      `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out' WHERE id = $1`,
      [revoked.id]
    );
    expect(await signIn.readSession(revoked.hash)).toBeNull();
    const idle = await browserSession(accountId);
    await owner.query(
      `UPDATE uts.browser_sessions SET idle_expires_at = now() - interval '1 second' WHERE id = $1`,
      [idle.id]
    );
    expect(await signIn.readSession(idle.hash)).toBeNull();
    const live = await browserSession(accountId);
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [accountId]
    );
    expect(await signIn.readSession(live.hash)).toBeNull();
  });

  it('ends only the named issuer session and republishes its feed entry on retry', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const other = await browserSession(accountId);
    const { userCodeHash, deviceCodeId } = await deviceCode();
    const entry = {
      userCodeHash,
      deviceCodeId,
      sessionTokenHash: session.hash,
      clientIp: null,
      rpId: RP_ID,
    };
    expect(await signIn.readDeviceCode(entry)).toMatchObject({ outcome: 'pending' });

    const ended = await signIn.endSession(environment, session.hash);
    expect(ended).toEqual({
      feedEntries: [
        expect.objectContaining({ kind: 'session', id: session.id, revokedBefore: null }),
      ],
      targets: [],
    });
    expect(await signIn.readSession(session.hash)).toBeNull();
    expect(await signIn.readDeviceCode(entry)).toEqual({ outcome: 'no_session' });
    expect(
      await signIn.decideDeviceCode({ ...entry, environment, source: 'typed', approve: true })
    ).toBe('no_session');
    expect(await signIn.readSession(other.hash)).toMatchObject({ sessionId: other.id });
    expect(await signIn.endSession(environment, session.hash)).toEqual(ended);
    expect(await signIn.endSession(environment, randomBytes(32))).toEqual({
      feedEntries: [],
      targets: [],
    });
    expect(await auditTypes(accountId)).toEqual(['ai.kilo.uts.session.revoked']);
  });
});

describe('passkey sign-in', () => {
  it('creates a browser session once per challenge and writes its audit row', async () => {
    const accountId = await insertAccount(owner);
    const passkey = await storedPasskey(accountId, 4);
    const { hash, result } = await challenge('sign_in');
    expect(result).toEqual({ outcome: 'created', registration: null, passkeys: [] });

    const read = await signIn.readAssertion({
      ceremony: 'sign_in',
      challengeHash: hash,
      credentialId: passkey.credentialId,
      sessionTokenHash: null,
    });
    expect(read).toMatchObject({
      outcome: 'ok',
      passkeyId: passkey.id,
      accountId,
      signCount: 4n,
      transports: ['internal', 'hybrid'],
    });
    if (read.outcome !== 'ok') throw new Error('expected the passkey');
    expect(Buffer.from(read.userHandle).equals(passkey.userHandle)).toBe(true);

    const sessionValue = token();
    const signedIn = await signIn.completeSignIn({
      environment,
      challengeHash: hash,
      passkeyId: passkey.id,
      previousCount: 4n,
      newCount: 5n,
      backedUp: true,
      sessionTokenHash: sha256(sessionValue),
      network,
    });
    expect(signedIn).toMatchObject({
      outcome: 'signed_in',
      session: { accountId, amr: ['passkey'] },
    });
    expect(await signIn.readSession(sha256(sessionValue))).toMatchObject({
      accountId,
      amr: ['passkey'],
    });

    const again = await signIn.completeSignIn({
      environment,
      challengeHash: hash,
      passkeyId: passkey.id,
      previousCount: 5n,
      newCount: 6n,
      backedUp: true,
      sessionTokenHash: sha256(token()),
      network,
    });
    expect(again).toEqual({ outcome: 'challenge_used' });
    expect(
      await signIn.readAssertion({
        ceremony: 'sign_in',
        challengeHash: hash,
        credentialId: passkey.credentialId,
        sessionTokenHash: null,
      })
    ).toEqual({ outcome: 'unknown_challenge' });

    const rows = await auditRows(accountId);
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.session.created']);
    expect(rows[0].event.data).toMatchObject({
      classUid: 3002,
      outcome: 'success',
      attributes: {
        method: 'passkey',
        sessionKind: 'browser',
        passkeyId: passkey.id,
        country: 'DE',
      },
    });
    expect(await eventsText(accountId)).not.toContain(sessionValue);
  });

  it('refuses a counter that moved since the read, and a blocked account', async () => {
    const accountId = await insertAccount(owner);
    const passkey = await storedPasskey(accountId, 7);
    const first = await challenge('sign_in');
    expect(
      await signIn.completeSignIn({
        environment,
        challengeHash: first.hash,
        passkeyId: passkey.id,
        previousCount: 6n,
        newCount: 8n,
        backedUp: false,
        sessionTokenHash: sha256(token()),
        network,
      })
    ).toEqual({ outcome: 'counter_conflict' });

    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [accountId]
    );
    const second = await challenge('sign_in');
    expect(
      await signIn.completeSignIn({
        environment,
        challengeHash: second.hash,
        passkeyId: passkey.id,
        previousCount: 7n,
        newCount: 8n,
        backedUp: false,
        sessionTokenHash: sha256(token()),
        network,
      })
    ).toEqual({ outcome: 'account_inactive' });
    expect(await auditTypes(accountId)).toEqual([]);
  });

  it('refuses an account whose address is in a domain that requires SSO (migration 0009)', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const domain = `${randomBytes(4).toString('hex')}.example.org`;
    authorityFixture.connection(orgId, {
      workosConnectionId: `conn_${randomBytes(6).toString('hex')}`,
    });
    authorityFixture.domain(orgId, domain);
    authorityFixture.policy(orgId, 'required');
    await owner.query('UPDATE uts.accounts SET primary_email = $2 WHERE id = $1', [
      accountId,
      `member@${domain}`,
    ]);
    const passkey = await storedPasskey(accountId, 7);
    const sessionTokenHash = sha256(token());
    const { hash } = await challenge('sign_in');
    expect(
      await signIn.completeSignIn({
        environment,
        challengeHash: hash,
        passkeyId: passkey.id,
        previousCount: 7n,
        newCount: 8n,
        backedUp: false,
        sessionTokenHash,
        network,
      })
    ).toEqual({ outcome: 'sso_required', email: `member@${domain}` });
    const sessions = await owner.query('SELECT 1 FROM uts.browser_sessions WHERE token_hash = $1', [
      sessionTokenHash,
    ]);
    expect(sessions.rows).toEqual([]);
    expect(await auditTypes(accountId)).toEqual(['ai.kilo.uts.sign_in.denied']);
  });

  it('refuses a passkey settlement from the live authority when the domain becomes required inside the absence window', async () => {
    resetSsoAuthorityCache();
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const domain = `${randomBytes(4).toString('hex')}.example.org`;
    authorityFixture.connection(orgId, {
      workosConnectionId: `conn_${randomBytes(6).toString('hex')}`,
      workosOrganizationId: `org_${randomBytes(6).toString('hex')}`,
    });
    const email = `member@${domain}`;
    await owner.query('UPDATE uts.accounts SET primary_email = $2 WHERE id = $1', [
      accountId,
      email,
    ]);
    const cached = memoizeSsoAuthority(authorityFixture.sso);
    const fresh = identityStoreSignIn(new IdentityStore(app), cached, {
      freshSso: authorityFixture.sso,
    });
    // A page served before the policy existed memoizes the absence for 15 seconds.
    expect(await cached({ kind: 'domain', domain })).toEqual({ outcome: 'not_found' });
    authorityFixture.domain(orgId, domain);
    authorityFixture.policy(orgId, 'required');
    const passkey = await storedPasskey(accountId, 7);
    const { hash } = await challenge('sign_in');
    expect(
      await fresh.completeSignIn({
        environment,
        challengeHash: hash,
        passkeyId: passkey.id,
        previousCount: 7n,
        newCount: 8n,
        backedUp: false,
        sessionTokenHash: sha256(token()),
        network,
      })
    ).toEqual({ outcome: 'sso_required', email });
  });

  it('knows no passkey of another relying party, and writes one refusal row per minute', async () => {
    const accountId = await insertAccount(owner);
    const passkey = await storedPasskey(accountId);
    const other = randomBytes(32);
    const { hash } = await challenge('sign_in');
    expect(
      await signIn.readAssertion({
        ceremony: 'sign_in',
        challengeHash: hash,
        credentialId: other,
        sessionTokenHash: null,
      })
    ).toEqual({ outcome: 'unknown_passkey' });
    await owner.query(
      `UPDATE uts.passkey_credentials SET rp_id = 'app.example.com' WHERE id = $1`,
      [passkey.id]
    );
    expect(
      await signIn.readAssertion({
        ceremony: 'sign_in',
        challengeHash: hash,
        credentialId: passkey.credentialId,
        sessionTokenHash: null,
      })
    ).toEqual({ outcome: 'unknown_passkey' });

    await signIn.recordPasskeyFailure(environment, passkey.id, 'sign_in', 'assertion invalid');
    await signIn.recordPasskeyFailure(environment, passkey.id, 'sign_in', 'assertion invalid');
    const rows = await auditRows(accountId);
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.passkey.assertion_refused']);
    expect(rows[0].event.data).toMatchObject({
      outcome: 'denied',
      outcomeDetail: 'assertion invalid',
    });
  });
});

describe('passkey registration', () => {
  it('rejects unaudited registrations and only opens a passkey gate with its consumed mailbox proof', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const emailHash = randomBytes(32);
    const codeHash = randomBytes(32);
    await owner.query(
      `INSERT INTO uts.email_codes (purpose, account_id, address, email_hash, code_hash, expires_at)
       VALUES ('tier_a', $1, 'current', $2, $3, now() + interval '10 minutes')`,
      [accountId, emailHash, codeHash]
    );
    const openGate = () =>
      new IdentityStore(app).transaction(tx =>
        openBrowserTierAGatePass(tx, {
          environment,
          sessionTokenHash: session.hash,
          action: 'passkey_add',
          emailHash,
          codeHash,
          newEmailHash: null,
          newCodeHash: null,
        })
      );
    // A silent provider sign-in is recent, but proves no one: the right code does not help it, and
    // stays unspent.
    const setProven = (value: string) =>
      owner.query(`UPDATE uts.browser_sessions SET proven_auth_time = ${value} WHERE id = $1`, [
        session.id,
      ]);
    await setProven('NULL');
    expect(await openGate()).toEqual({ outcome: 'gate_required' });
    await setProven('auth_time');
    const gate = await openGate();
    if (gate.outcome !== 'opened') throw new Error(`expected a passkey gate, got ${gate.outcome}`);
    const { hash, result } = await challenge('registration', session.hash);
    if (result.outcome !== 'created' || result.registration === null) {
      throw new Error('expected a registration challenge');
    }
    const input = {
      environment,
      sessionTokenHash: session.hash,
      challengeHash: hash,
      credentialId: randomBytes(32),
      publicKey: randomBytes(77),
      signCount: 0n,
      aaguid: null,
      transports: [],
      backupEligible: false,
      backedUp: false,
      name: 'Key',
    } satisfies RegistrationInput;
    expect(await signIn.registerPasskey(input)).toMatchObject({ outcome: 'registered' });
  });

  it('serializes passkey registration against a concurrent sign-out of the session', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    await insertGatePass(owner, accountId, 'passkey_add', session.id);
    const { hash, result } = await challenge('registration', session.hash);
    if (result.outcome !== 'created') throw new Error('expected a registration challenge');
    const input = {
      environment,
      sessionTokenHash: session.hash,
      challengeHash: hash,
      credentialId: randomBytes(32),
      publicKey: randomBytes(77),
      signCount: 0n,
      aaguid: null,
      transports: [],
      backupEligible: false,
      backedUp: false,
      name: 'Key',
    } satisfies RegistrationInput;
    // A sign-out holds the session row uncommitted: registration's re-read under the account
    // lock takes the row FOR SHARE and waits, instead of registering into an ending session.
    const blocker = await db.connectAsOwner();
    const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
      .rows[0].pid;
    await blocker.query('BEGIN');
    await blocker.query(
      `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(),
         revoke_reason = 'sign_out' WHERE id = $1`,
      [session.id]
    );
    const registering = signIn.registerPasskey(input);
    try {
      await waitForLockWaiters(owner, blockerPid, 1);
    } finally {
      await blocker.query('COMMIT');
      await blocker.end();
    }
    expect(await registering).toEqual({ outcome: 'no_session' });
  });

  it('needs a session, and refuses a challenge without its tier A pass so no credential is orphaned', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    expect((await challenge('registration', randomBytes(32))).result).toEqual({
      outcome: 'no_session',
    });
    // No open passkey_add pass for this session: no challenge is issued at all, so the browser
    // can never create a credential the register statement would refuse.
    expect((await challenge('registration', session.hash)).result).toEqual({
      outcome: 'gate_required',
    });
    // A pass of another session of the account does not count.
    await insertGatePass(owner, accountId, 'passkey_add');
    expect((await challenge('registration', session.hash)).result).toEqual({
      outcome: 'gate_required',
    });

    const passId = await insertGatePass(owner, accountId, 'passkey_add', session.id);
    const { hash, result } = await challenge('registration', session.hash);
    if (result.outcome !== 'created' || result.registration === null) {
      throw new Error('expected a registration challenge');
    }
    expect(result.registration.accountEmail).toMatch(/@example\.com$/);
    expect(result.passkeys).toEqual([]);

    const credentialId = randomBytes(32);
    const register = (challengeHash: Buffer, id = credentialId) =>
      signIn.registerPasskey({
        environment,
        challengeHash,
        sessionTokenHash: session.hash,
        credentialId: id,
        publicKey: randomBytes(77),
        signCount: 0n,
        aaguid: randomUUID(),
        transports: ['internal'],
        backupEligible: true,
        backedUp: true,
        name: 'Work laptop',
      });
    const registered = await register(hash);
    expect(registered.outcome).toBe('registered');
    if (registered.outcome !== 'registered') throw new Error('expected a passkey');
    // The page signals this list to the browser's passkey provider (WebAuthn Level 3).
    expect(registered.accepted).toEqual([
      {
        userId: Buffer.from(result.registration.userHandle).toString('base64url'),
        credentialIds: [credentialId.toString('base64url')],
      },
    ]);
    expect(await register(hash)).toEqual({ outcome: 'challenge_used' });

    const stored = await owner.query<{ user_handle: Buffer; gate_pass_id: string; rp_id: string }>(
      'SELECT user_handle, gate_pass_id, rp_id FROM uts.passkey_credentials WHERE id = $1',
      [registered.passkeyId]
    );
    expect(stored.rows[0]).toMatchObject({ gate_pass_id: passId, rp_id: RP_ID });
    expect(stored.rows[0].user_handle.equals(Buffer.from(result.registration.userHandle))).toBe(
      true
    );
    const pass = await owner.query<{ status: string }>(
      'SELECT status FROM uts.gate_passes WHERE id = $1',
      [passId]
    );
    expect(pass.rows[0].status).toBe('consumed');
    const notice = await owner.query<{ kind: string; details: unknown }>(
      'SELECT kind, details FROM uts.notices WHERE account_id = $1',
      [accountId]
    );
    expect(notice.rows).toEqual([
      {
        kind: 'sign_in_method_changed',
        details: { change: 'passkey_added', passkeyId: registered.passkeyId },
      },
    ]);
    const rows = await auditRows(accountId);
    // The challenge-time gate refusals write no audit row; only the registration does.
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.passkey.registered']);
    expect(rows[0].event.data.attributes).toMatchObject({
      passkeyId: registered.passkeyId,
      gatePassId: passId,
      rpId: RP_ID,
    });

    // The next registration reuses the account's user handle and excludes the passkey. Its
    // challenge needs a fresh pass of this session, consumed by the first registration.
    await insertGatePass(owner, accountId, 'passkey_add', session.id);
    const next = await challenge('registration', session.hash);
    if (next.result.outcome !== 'created' || next.result.registration === null) {
      throw new Error('expected a registration challenge');
    }
    expect(
      Buffer.from(next.result.registration.userHandle).equals(
        Buffer.from(result.registration.userHandle)
      )
    ).toBe(true);
    expect(
      next.result.passkeys.map(item => Buffer.from(item.credentialId).equals(credentialId))
    ).toEqual([true]);
    expect(await register(next.hash)).toEqual({ outcome: 'already_registered' });
  });

  it('reads the passkey page signal by user handle, accepted only where UTS manages the account', async () => {
    const accountId = await insertAccount(owner);
    const first = await storedPasskey(accountId);
    const second = await storedPasskey(accountId);
    const other = await storedPasskey(accountId);
    const elsewhere = await storedPasskey(accountId);
    // `first` and `second` share a user handle; `first` is the oldest; `elsewhere` belongs to
    // another relying party and so to none of this one's signals.
    await owner.query(
      `UPDATE uts.passkey_credentials SET user_handle = $2, added_at = now() - interval '1 day'
       WHERE id = $1`,
      [first.id, first.userHandle]
    );
    await owner.query('UPDATE uts.passkey_credentials SET user_handle = $2 WHERE id = $1', [
      second.id,
      first.userHandle,
    ]);
    await owner.query(
      `UPDATE uts.passkey_credentials SET rp_id = 'app.example.com' WHERE id = $1`,
      [elsewhere.id]
    );
    const email = (
      await owner.query<{ primary_email: string }>(
        'SELECT primary_email FROM uts.accounts WHERE id = $1',
        [accountId]
      )
    ).rows[0].primary_email;
    const id = (bytes: Buffer) => bytes.toString('base64url');
    const users = [
      {
        userId: id(first.userHandle),
        credentialIds: [id(first.credentialId), id(second.credentialId)],
      },
      { userId: id(other.userHandle), credentialIds: [id(other.credentialId)] },
    ];
    expect(await signIn.readPasskeySignal(accountId, RP_ID)).toEqual({
      name: email,
      users: expect.arrayContaining(users),
      accepted: true,
    });
    expect((await signIn.readPasskeySignal(accountId, RP_ID))?.users).toHaveLength(2);

    // Web manages an imported account: its list here is a mirror and is never sent as accepted.
    await owner.query('UPDATE uts.accounts SET imported_at = now() WHERE id = $1', [accountId]);
    expect(await signIn.readPasskeySignal(accountId, RP_ID)).toMatchObject({ accepted: false });
    expect(await signIn.readPasskeySignal(randomUUID(), RP_ID)).toBeNull();
  });

  it('takes no challenge of another session, and stops at 20 passkeys', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const other = await browserSession(accountId);
    const { hash } = await challenge('registration', other.hash);
    await insertGatePass(owner, accountId, 'passkey_add', session.id);
    const input: RegistrationInput = {
      environment,
      challengeHash: hash,
      sessionTokenHash: session.hash,
      credentialId: randomBytes(32),
      publicKey: randomBytes(77),
      signCount: 0n,
      aaguid: null,
      transports: [],
      backupEligible: false,
      backedUp: false,
      name: 'Key',
    };
    expect(await signIn.registerPasskey(input)).toEqual({ outcome: 'challenge_used' });
    for (let index = 0; index < 20; index++) await storedPasskey(accountId);
    expect((await challenge('registration', session.hash)).result).toEqual({
      outcome: 'limit_reached',
    });
  });
});

describe('tier A gate pass', () => {
  const insertTierACode = async (
    accountId: string,
    address: 'current' | 'new',
    emailHash: Buffer,
    codeHash: Buffer
  ) => {
    const result = await owner.query<{ id: string }>(
      `INSERT INTO uts.email_codes (purpose, account_id, address, email_hash, code_hash, expires_at)
       VALUES ('tier_a', $1, $2, $3, $4, now() + interval '10 minutes')
       RETURNING id`,
      [accountId, address, emailHash, codeHash]
    );
    return result.rows[0].id;
  };

  const codesOf = (accountId: string) =>
    owner.query<{
      id: string;
      address: string;
      status: string;
      attempts: number;
      consumed: boolean;
    }>(
      `SELECT id, address, status, attempts, consumed_at IS NOT NULL AS consumed
       FROM uts.email_codes WHERE account_id = $1
       ORDER BY address, created_at`,
      [accountId]
    );

  const openGate = (
    sessionHash: Buffer,
    input: {
      action: 'passkey_add' | 'method_add' | 'email_change';
      emailHash: Buffer;
      codeHash: Buffer;
      newEmailHash?: Buffer;
      newCodeHash?: Buffer;
    }
  ) =>
    new IdentityStore(app).transaction(tx =>
      openBrowserTierAGatePass(tx, {
        environment,
        sessionTokenHash: sessionHash,
        action: input.action,
        emailHash: input.emailHash,
        codeHash: input.codeHash,
        newEmailHash: input.newEmailHash ?? null,
        newCodeHash: input.newCodeHash ?? null,
      })
    );

  it('counts a wrong code once, exhausts at five attempts, and opens nothing', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const emailHash = randomBytes(32);
    const codeHash = randomBytes(32);
    const wrongCodeHash = randomBytes(32);
    const codeId = await insertTierACode(accountId, 'current', emailHash, codeHash);

    expect(
      await openGate(session.hash, { action: 'passkey_add', emailHash, codeHash: wrongCodeHash })
    ).toEqual({ outcome: 'code_invalid' });
    expect((await codesOf(accountId)).rows).toEqual([
      { id: codeId, address: 'current', status: 'pending', attempts: 1, consumed: false },
    ]);
    expect(
      (await owner.query('SELECT 1 FROM uts.gate_passes WHERE account_id = $1', [accountId])).rows
    ).toEqual([]);

    await owner.query('UPDATE uts.email_codes SET attempts = 4 WHERE id = $1', [codeId]);
    expect(
      await openGate(session.hash, { action: 'passkey_add', emailHash, codeHash: wrongCodeHash })
    ).toEqual({ outcome: 'code_invalid' });
    expect((await codesOf(accountId)).rows).toEqual([
      { id: codeId, address: 'current', status: 'exhausted', attempts: 5, consumed: false },
    ]);

    // An exhausted code refuses even the right code and keeps its attempts at five.
    expect(await openGate(session.hash, { action: 'passkey_add', emailHash, codeHash })).toEqual({
      outcome: 'code_invalid',
    });
    expect((await codesOf(accountId)).rows).toEqual([
      { id: codeId, address: 'current', status: 'exhausted', attempts: 5, consumed: false },
    ]);
    expect(
      (await owner.query('SELECT 1 FROM uts.gate_passes WHERE account_id = $1', [accountId])).rows
    ).toEqual([]);
    expect(await auditTypes(accountId)).toEqual(['ai.kilo.uts.gate.refused']);
  });

  it('opens email_change with both current and new codes, consuming both and auditing the pass', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const currentEmailHash = randomBytes(32);
    const currentCodeHash = randomBytes(32);
    const newEmailHash = randomBytes(32);
    const newCodeHash = randomBytes(32);
    const currentId = await insertTierACode(
      accountId,
      'current',
      currentEmailHash,
      currentCodeHash
    );
    const newId = await insertTierACode(accountId, 'new', newEmailHash, newCodeHash);

    const opened = await openGate(session.hash, {
      action: 'email_change',
      emailHash: currentEmailHash,
      codeHash: currentCodeHash,
      newEmailHash,
      newCodeHash,
    });
    expect(opened.outcome).toBe('opened');
    if (opened.outcome !== 'opened') throw new Error('expected an email change pass');

    expect((await codesOf(accountId)).rows).toEqual([
      { id: currentId, address: 'current', status: 'consumed', attempts: 0, consumed: true },
      { id: newId, address: 'new', status: 'consumed', attempts: 0, consumed: true },
    ]);
    const pass = await owner.query<{
      action: string;
      tier: string;
      satisfied_by: string[];
      status: string;
      email_proof_id: string | null;
      expires_at: Date;
    }>(
      `SELECT action, tier, satisfied_by::text[] AS satisfied_by, status, email_proof_id, expires_at
       FROM uts.gate_passes WHERE id = $1`,
      [opened.gatePassId]
    );
    expect(pass.rows).toEqual([
      {
        action: 'email_change',
        tier: 'a',
        satisfied_by: ['recent_sign_in', 'email_code', 'email_code_new'],
        status: 'open',
        email_proof_id: null,
        expires_at: opened.expiresAt,
      },
    ]);
    const rows = await auditRows(accountId);
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.gate.passed']);
    expect(rows[0].event.data).toMatchObject({
      outcome: 'success',
      attributes: {
        action: 'email_change',
        tier: 'a',
        gateChecks: ['recent_sign_in', 'email_code', 'email_code_new'],
        gatePassId: opened.gatePassId,
        sessionId: session.id,
      },
    });
  });

  it('leaves the valid sibling pending when an email_change code is wrong, then opens when both match', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const currentEmailHash = randomBytes(32);
    const currentCodeHash = randomBytes(32);
    const newEmailHash = randomBytes(32);
    const newCodeHash = randomBytes(32);
    const currentId = await insertTierACode(
      accountId,
      'current',
      currentEmailHash,
      currentCodeHash
    );
    const newId = await insertTierACode(accountId, 'new', newEmailHash, newCodeHash);
    const wrongCurrentCodeHash = randomBytes(32);
    const wrongNewCodeHash = randomBytes(32);
    const passCount = async () =>
      (
        await owner.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM uts.gate_passes WHERE account_id = $1',
          [accountId]
        )
      ).rows[0].count;

    // The wrong new code counts only its own address; the right current code stays pending.
    expect(
      await openGate(session.hash, {
        action: 'email_change',
        emailHash: currentEmailHash,
        codeHash: currentCodeHash,
        newEmailHash,
        newCodeHash: wrongNewCodeHash,
      })
    ).toEqual({ outcome: 'code_invalid' });
    expect((await codesOf(accountId)).rows).toEqual([
      { id: currentId, address: 'current', status: 'pending', attempts: 0, consumed: false },
      { id: newId, address: 'new', status: 'pending', attempts: 1, consumed: false },
    ]);

    // The wrong current code counts only its own address; the right new code stays untouched.
    expect(
      await openGate(session.hash, {
        action: 'email_change',
        emailHash: currentEmailHash,
        codeHash: wrongCurrentCodeHash,
        newEmailHash,
        newCodeHash,
      })
    ).toEqual({ outcome: 'code_invalid' });
    expect((await codesOf(accountId)).rows).toEqual([
      { id: currentId, address: 'current', status: 'pending', attempts: 1, consumed: false },
      { id: newId, address: 'new', status: 'pending', attempts: 1, consumed: false },
    ]);
    expect(await passCount()).toBe(0);

    const opened = await openGate(session.hash, {
      action: 'email_change',
      emailHash: currentEmailHash,
      codeHash: currentCodeHash,
      newEmailHash,
      newCodeHash,
    });
    expect(opened.outcome).toBe('opened');
    if (opened.outcome !== 'opened') throw new Error('expected an email change pass');
    expect((await codesOf(accountId)).rows).toEqual([
      { id: currentId, address: 'current', status: 'consumed', attempts: 1, consumed: true },
      { id: newId, address: 'new', status: 'consumed', attempts: 1, consumed: true },
    ]);
    expect(await passCount()).toBe(1);
    expect(await auditTypes(accountId)).toEqual([
      'ai.kilo.uts.gate.refused',
      'ai.kilo.uts.gate.passed',
    ]);
  });
});

describe('passkey step-up', () => {
  it('needs a passkey of the account and records a 10-minute gate step-up of the session', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId, 30);
    expect((await challenge('step_up', session.hash)).result).toMatchObject({
      outcome: 'no_passkey',
      recent: false,
      sso: false,
      email: expect.any(String),
    });
    const passkey = await storedPasskey(accountId, 1);
    const { hash, result } = await challenge('step_up', session.hash);
    expect(result).toMatchObject({ outcome: 'created', registration: null });
    if (result.outcome !== 'created') throw new Error('expected a step-up challenge');
    expect(result.passkeys).toHaveLength(1);
    expect(result.passkeys[0].transports).toEqual(['internal', 'hybrid']);

    // Another session cannot use this session's challenge.
    const other = await browserSession(accountId);
    expect(
      await signIn.readAssertion({
        ceremony: 'step_up',
        challengeHash: hash,
        credentialId: passkey.credentialId,
        sessionTokenHash: other.hash,
      })
    ).toEqual({ outcome: 'unknown_challenge' });
    // The page's named session is compared on the challenge's own live read, before it is
    // stored or consumed. A newer step-up challenge of the session supersedes the earlier one.
    const named = await challenge('step_up', session.hash, session.id);
    expect(named.result).toMatchObject({ outcome: 'created' });
    expect((await challenge('step_up', session.hash, other.id)).result).toEqual({
      outcome: 'session_mismatch',
    });
    expect(
      await signIn.readAssertion({
        ceremony: 'step_up',
        challengeHash: hash,
        credentialId: passkey.credentialId,
        sessionTokenHash: session.hash,
        expectedSessionId: session.id,
      })
    ).toEqual({ outcome: 'unknown_challenge' });
    expect(
      await signIn.readAssertion({
        ceremony: 'step_up',
        challengeHash: named.hash,
        credentialId: passkey.credentialId,
        sessionTokenHash: session.hash,
        expectedSessionId: other.id,
      })
    ).toEqual({ outcome: 'session_mismatch' });
    expect(
      await signIn.readAssertion({
        ceremony: 'step_up',
        challengeHash: named.hash,
        credentialId: passkey.credentialId,
        sessionTokenHash: session.hash,
        expectedSessionId: session.id,
      })
    ).toMatchObject({ outcome: 'ok', passkeyId: passkey.id });

    const stepUp = await signIn.completeStepUp({
      environment,
      challengeHash: named.hash,
      sessionTokenHash: session.hash,
      passkeyId: passkey.id,
      previousCount: 1n,
      newCount: 2n,
      backedUp: true,
      purpose: 'generic',
    });
    expect(stepUp.outcome).toBe('completed');
    const stored = await owner.query<{ lifetime: number; purpose: string }>(
      `SELECT extract(epoch FROM expires_at - completed_at)::int AS lifetime, purpose
       FROM uts.step_ups WHERE browser_session_id = $1`,
      [session.id]
    );
    expect(stored.rows).toEqual([{ lifetime: 600, purpose: 'gate' }]);
    expect(await auditTypes(accountId)).toEqual(['ai.kilo.uts.step_up.completed']);
  });

  it('offers a device-bound-only step-up only device-bound passkeys, and no challenge without one', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const synced = await storedPasskey(accountId, 0);
    const deviceBoundOnly = async () => {
      const value = token();
      const result = await signIn.createChallenge({
        ceremony: 'step_up',
        challengeHash: sha256(value),
        rpId: RP_ID,
        sessionTokenHash: session.hash,
        newUserHandle: null,
        deviceBoundOnly: true,
      });
      return { hash: sha256(value), result };
    };
    const challengeStatus = async (hash: Buffer) =>
      (
        await owner.query<{ status: string }>(
          'SELECT status FROM uts.webauthn_challenges WHERE challenge_hash = $1',
          [hash]
        )
      ).rows.map(row => row.status);

    // Off, the synced passkey is offered as before.
    const pending = await challenge('step_up', session.hash);
    if (pending.result.outcome !== 'created') throw new Error('expected a step-up challenge');
    expect(pending.result.passkeys.map(key => key.backupEligible)).toEqual([true]);
    // On, an account holding only synced passkeys gets no challenge, and its pending one stands.
    const refused = await deviceBoundOnly();
    expect(refused.result).toEqual({ outcome: 'hardware_passkey_required' });
    expect(await challengeStatus(refused.hash)).toEqual([]);
    expect(await challengeStatus(pending.hash)).toEqual(['issued']);

    const bound = await storedPasskey(accountId, 0, undefined, false);
    const every = await challenge('step_up', session.hash);
    if (every.result.outcome !== 'created') throw new Error('expected a step-up challenge');
    expect(
      every.result.passkeys.map(key => [
        Buffer.from(key.credentialId).toString('hex'),
        key.backupEligible,
      ])
    ).toEqual([
      [synced.credentialId.toString('hex'), true],
      [bound.credentialId.toString('hex'), false],
    ]);
    const only = await deviceBoundOnly();
    if (only.result.outcome !== 'created') throw new Error('expected a step-up challenge');
    expect(only.result.passkeys.map(key => Buffer.from(key.credentialId).toString('hex'))).toEqual([
      bound.credentialId.toString('hex'),
    ]);
    // The assertion read names each passkey's flag, which the ceremony's own check refuses on.
    for (const [passkey, backupEligible] of [
      [synced, true],
      [bound, false],
    ] as const) {
      expect(
        await signIn.readAssertion({
          ceremony: 'step_up',
          challengeHash: only.hash,
          credentialId: passkey.credentialId,
          sessionTokenHash: session.hash,
        })
      ).toMatchObject({ outcome: 'ok', passkeyId: passkey.id, backupEligible });
    }
  });

  it('B3-C11: refuses a secret-CRUD confirmation challenge as a generic step-up', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const passkey = await storedPasskey(accountId, 1);
    const { hash } = await challenge('step_up', session.hash);
    await owner.query(
      `INSERT INTO uts.secret_crud_confirmations
         (account_id, browser_session_id, action, request_id, nonce, target, challenge_hash, expires_at)
       VALUES ($1, $2, 'secret_crud_approve', $4, 'nonce-c11', 'folder/key', $3, now() + interval '5 minutes')`,
      [accountId, session.id, hash, randomUUID()]
    );
    expect(
      await signIn.completeStepUp({
        environment,
        challengeHash: hash,
        sessionTokenHash: session.hash,
        passkeyId: passkey.id,
        previousCount: 1n,
        newCount: 2n,
        backedUp: true,
        purpose: 'generic',
      })
    ).toEqual({ outcome: 'challenge_used' });
  });

  it('B3-C2: a session through a deactivated SSO connection fails closed on session ceremonies', async () => {
    const accountId = await insertAccount(owner);
    await storedPasskey(accountId, 1);
    const session = await browserSession(accountId);
    const orgId = randomUUID();
    const connection = authorityFixture.connection(orgId, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `org_${randomUUID()}`,
    });
    authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
    authorityFixture.member(accountId, orgId, 'member');
    await owner.query(
      `UPDATE uts.browser_sessions
       SET amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3
       WHERE token_hash = $1`,
      [session.hash, connection.workosConnectionId, connection.workosOrganizationId]
    );
    expect((await challenge('step_up', session.hash)).result).toMatchObject({
      outcome: 'created',
    });
    authorityFixture.connectionStatus(connection.workosConnectionId, 'inactive');
    expect((await challenge('step_up', session.hash)).result).toEqual({ outcome: 'no_session' });
  });

  it('keeps one issued step-up challenge per session however often the options are asked (B3-13)', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    await storedPasskey(accountId, 1);
    for (let ask = 0; ask < 5; ask += 1) {
      expect((await challenge('step_up', session.hash)).result).toMatchObject({
        outcome: 'created',
      });
    }
    const issued = await owner.query(
      `SELECT 1 FROM uts.webauthn_challenges
       WHERE browser_session_id = $1 AND ceremony = 'step_up' AND status = 'issued'`,
      [session.id]
    );
    expect(issued.rowCount).toBe(1);
  });

  it('answers session_mismatch for an ended session the page named, and renews only on a match', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId, 30);
    const passkey = await storedPasskey(accountId, 1);
    const { hash } = await challenge('step_up', session.hash);
    const seenAge = async (sessionId: string) => {
      const stored = await owner.query<{ age: number }>(
        `SELECT extract(epoch FROM now() - last_seen_at)::int AS age
         FROM uts.browser_sessions WHERE id = $1`,
        [sessionId]
      );
      return stored.rows[0].age;
    };
    // The session ends and is stale enough that a renewal would move its last sighting.
    await owner.query(
      `UPDATE uts.browser_sessions SET last_seen_at = now() - interval '6 minutes',
              idle_expires_at = now() + interval '13 days',
              status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out' WHERE id = $1`,
      [session.id]
    );
    expect((await challenge('step_up', session.hash, session.id)).result).toEqual({
      outcome: 'session_mismatch',
    });
    expect(
      await signIn.readAssertion({
        ceremony: 'step_up',
        challengeHash: hash,
        credentialId: passkey.credentialId,
        sessionTokenHash: session.hash,
        expectedSessionId: session.id,
      })
    ).toEqual({ outcome: 'session_mismatch' });
    expect(await seenAge(session.id)).toBeGreaterThan(300);

    // A live session the page did not name is a mismatch too, and stays untouched.
    const other = await browserSession(accountId);
    await owner.query(
      `UPDATE uts.browser_sessions SET last_seen_at = now() - interval '6 minutes',
              idle_expires_at = now() + interval '13 days' WHERE id = $1`,
      [other.id]
    );
    expect((await challenge('step_up', other.hash, session.id)).result).toEqual({
      outcome: 'session_mismatch',
    });
    expect(
      await signIn.readAssertion({
        ceremony: 'step_up',
        challengeHash: hash,
        credentialId: passkey.credentialId,
        sessionTokenHash: other.hash,
        expectedSessionId: session.id,
      })
    ).toEqual({ outcome: 'session_mismatch' });
    expect(await seenAge(other.id)).toBeGreaterThan(300);
    // Naming that live session itself matches, issues the challenge, and renews it.
    expect((await challenge('step_up', other.hash, other.id)).result).toMatchObject({
      outcome: 'created',
    });
    expect(await seenAge(other.id)).toBeLessThan(60);
  });

  it('B3-33: only the staff step-up marks the handle proof that opens a step-up-gated staff scope', async () => {
    const accountId = await insertAccount(owner);
    const session = await handleBrowserSession(accountId);
    const passkey = await storedPasskey(accountId, 1);
    const store = new IdentityStore(app);
    const mintStepUp = () =>
      store.transaction(tx =>
        mintBrowserToken(
          tx,
          {
            environment,
            handleHash: session.handleHash,
            assertion: {
              jkt: randomBytes(32),
              jti: randomUUID(),
              expiresAt: new Date(Date.now() + 60_000),
            },
            scope: UTS_KEYS_REVOKE_KID_SCOPE,
            stepUp: true,
            orgId: null,
            revokeKid: `uts-token-07-${'A'.repeat(43)}`,
          },
          null
        )
      );
    let count = 1n;
    const stepUp = async (purpose: 'staff:uts:keys.revoke-kid' | 'generic') => {
      const { hash } = await challenge('step_up', session.hash);
      const result = await signIn.completeStepUp({
        environment,
        challengeHash: hash,
        sessionTokenHash: session.hash,
        passkeyId: passkey.id,
        previousCount: count,
        newCount: count + 1n,
        backedUp: true,
        purpose,
      });
      count += 1n;
      return result;
    };
    const handle = async () =>
      (
        await owner.query<{ age: number; handle_amr: string; amr: string; purpose: string | null }>(
          `SELECT extract(epoch FROM now() - handle_auth_time)::int AS age,
                  handle_amr::text AS handle_amr, amr::text AS amr,
                  handle_step_up_purpose AS purpose
           FROM uts.browser_sessions WHERE id = $1`,
          [session.id]
        )
      ).rows[0];
    // The seeded handle proof is 30 minutes old, outside the mint's 10-minute window.
    await expect(mintStepUp()).resolves.toMatchObject({ outcome: 'step_up_required' });

    // A generic step-up still folds a fresh passkey into the handle, but marks no purpose.
    expect(await stepUp('generic')).toMatchObject({ outcome: 'completed', handleUpdated: true });
    const generic = await handle();
    expect(generic).toEqual({
      age: expect.any(Number),
      handle_amr: '{sso,passkey}',
      amr: '{sso}',
      purpose: null,
    });
    expect(generic.age).toBeLessThan(5);
    await expect(mintStepUp()).resolves.toMatchObject({ outcome: 'step_up_required' });

    // The staff ceremony writes its exact scope-bound purpose beside the same fresh proof.
    expect(await stepUp('staff:uts:keys.revoke-kid')).toMatchObject({
      outcome: 'completed',
      handleUpdated: true,
    });
    expect(await handle()).toMatchObject({
      handle_amr: '{sso,passkey}',
      purpose: 'staff:uts:keys.revoke-kid',
    });
    await expect(mintStepUp()).resolves.toMatchObject({ outcome: 'issued' });

    // A later generic step-up replaces the proof and clears the staff mark.
    expect(await stepUp('generic')).toMatchObject({ outcome: 'completed', handleUpdated: true });
    expect(await handle()).toMatchObject({ purpose: null });
    await expect(mintStepUp()).resolves.toMatchObject({ outcome: 'step_up_required' });
  });

  it('B3-33: refuses a staff purpose beside a stale passkey proof', async () => {
    const accountId = await insertAccount(owner);
    const session = await handleBrowserSession(accountId);
    await owner.query(
      `UPDATE uts.browser_sessions SET handle_amr = '{sso,passkey}', handle_step_up_purpose = 'staff:uts:keys.revoke-kid'
       WHERE id = $1`,
      [session.id]
    );
    await expect(
      new IdentityStore(app).transaction(tx =>
        mintBrowserToken(
          tx,
          {
            environment,
            handleHash: session.handleHash,
            assertion: {
              jkt: randomBytes(32),
              jti: randomUUID(),
              expiresAt: new Date(Date.now() + 60_000),
            },
            scope: UTS_KEYS_REVOKE_KID_SCOPE,
            stepUp: true,
            orgId: null,
            revokeKid: `uts-token-07-${'A'.repeat(43)}`,
          },
          null
        )
      )
    ).resolves.toMatchObject({ outcome: 'step_up_required' });
  });

  it('leaves a handle-less session untouched by a completed step-up', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId, 30);
    const passkey = await storedPasskey(accountId, 1);
    const { hash } = await challenge('step_up', session.hash);
    const stepUp = await signIn.completeStepUp({
      environment,
      challengeHash: hash,
      sessionTokenHash: session.hash,
      passkeyId: passkey.id,
      previousCount: 1n,
      newCount: 2n,
      backedUp: true,
      purpose: 'generic',
    });
    expect(stepUp).toMatchObject({ outcome: 'completed', handleUpdated: false });
    const stored = await owner.query<{
      handle_hash: Buffer | null;
      handle_auth_time: Date | null;
      handle_amr: string[] | null;
    }>(
      `SELECT handle_hash, handle_auth_time, handle_amr
       FROM uts.browser_sessions WHERE id = $1`,
      [session.id]
    );
    expect(stored.rows).toEqual([{ handle_hash: null, handle_auth_time: null, handle_amr: null }]);
  });

  it('does not stamp a session revoked while the ceremony completes', async () => {
    const accountId = await insertAccount(owner);
    const session = await handleBrowserSession(accountId);
    const passkey = await storedPasskey(accountId, 1);
    const { hash } = await challenge('step_up', session.hash);
    const stepUpStore = identityStoreSignIn(
      new IdentityStore(await db.connect('uts_app_a')),
      authorityFixture.sso,
      { freshOrgs: authorityFixture.orgs }
    );
    const blocker = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM uts.browser_sessions WHERE id = $1 FOR UPDATE', [
      session.id,
    ]);
    const pending = stepUpStore.completeStepUp({
      environment,
      challengeHash: hash,
      sessionTokenHash: session.hash,
      passkeyId: passkey.id,
      previousCount: 1n,
      newCount: 2n,
      backedUp: true,
      purpose: 'generic',
    });
    // A failed wait must not leave the blocked promise unhandled.
    void pending.catch(() => undefined);
    try {
      await waitForLockWaiters(owner, pid, 1);
    } finally {
      // The ceremony already read this live session; ending it now must not be stamped.
      await blocker.query(
        `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(),
           revoke_reason = 'replaced' WHERE id = $1`,
        [session.id]
      );
      await blocker.query('COMMIT');
    }
    expect(await pending).toMatchObject({ outcome: 'completed', handleUpdated: false });
    const stored = await owner.query<{ status: string; age: number; handle_amr: string }>(
      `SELECT status, extract(epoch FROM now() - handle_auth_time)::int AS age,
              handle_amr::text AS handle_amr
       FROM uts.browser_sessions WHERE id = $1`,
      [session.id]
    );
    expect(stored.rows[0].status).toBe('revoked');
    expect(stored.rows[0].handle_amr).toBe('{sso}');
    expect(stored.rows[0].age).toBeGreaterThan(1500);
  });

  it('refuses a step-up whose page names another session, consuming nothing', async () => {
    const accountId = await insertAccount(owner);
    const session = await handleBrowserSession(accountId);
    const passkey = await storedPasskey(accountId, 1);
    const { hash } = await challenge('step_up', session.hash);
    const stepUp = await signIn.completeStepUp({
      environment,
      challengeHash: hash,
      sessionTokenHash: session.hash,
      passkeyId: passkey.id,
      previousCount: 1n,
      newCount: 2n,
      backedUp: true,
      purpose: 'generic',
      expectedSessionId: randomUUID(),
    });
    expect(stepUp).toEqual({ outcome: 'session_mismatch' });
    const steps = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.step_ups WHERE browser_session_id = $1',
      [session.id]
    );
    expect(steps.rows).toEqual([{ count: 0 }]);
    const issued = await owner.query<{ status: string }>(
      'SELECT status FROM uts.webauthn_challenges WHERE challenge_hash = $1',
      [hash]
    );
    expect(issued.rows).toEqual([{ status: 'issued' }]);
    const stored = await owner.query<{ age: number; handle_amr: string }>(
      `SELECT extract(epoch FROM now() - handle_auth_time)::int AS age,
              handle_amr::text AS handle_amr
       FROM uts.browser_sessions WHERE id = $1`,
      [session.id]
    );
    expect(stored.rows[0].handle_amr).toBe('{sso}');
    expect(stored.rows[0].age).toBeGreaterThan(1500);
  });
});

/** A pending device code with a fresh device code and user code. */
async function deviceCode(
  scopes = ['gateway:models.read', 'kilo-chat:messages.read'],
  orgId: string | null = null
) {
  const code = token();
  const userCodeHash = randomBytes(32);
  const created = await signIn.createDeviceCode({
    deviceCodeHash: sha256(code),
    userCodeHash,
    clientId: 'kilo-cli',
    scopes,
    orgId,
    // Each code from its own address, so the 5-pending cap per address never applies here.
    network: { ...network, clientIp: `10.${randomBytes(3).join('.')}` },
  });
  expect(created).toMatchObject({ outcome: 'created', interval: 5 });
  const {
    rows: [{ id: deviceCodeId }],
  } = await owner.query<{ id: string }>(
    'SELECT id FROM uts.device_codes WHERE device_code_hash = $1',
    [sha256(code)]
  );
  return { code, userCodeHash, deviceCodeId };
}

/** An address on a client network of its own, an IPv4 /24 no other test uses. */
function ownNetwork(): (host: number) => string {
  const [first, second] = randomBytes(2);
  return host => `10.${first}.${second}.${host}`;
}

/** `count` wrong user codes entered by the session from `clientIp`. */
async function enterWrongCodes(sessionHash: Buffer, clientIp: string, count: number) {
  for (let attempt = 0; attempt < count; attempt++) {
    const read = await signIn.readDeviceCode({
      userCodeHash: randomBytes(32),
      sessionTokenHash: sessionHash,
      clientIp,
      rpId: RP_ID,
    });
    expect(read.outcome).toBe('unknown_code');
  }
}

function exchangeInput(
  code: string,
  overrides: Partial<NonNullable<DeviceExchangeInput['firstParty']>> = {}
): DeviceExchangeInput {
  return {
    environment,
    deviceCodeHash: sha256(code),
    clientId: 'kilo-cli',
    firstParty: {
      clientClass: 'desktop',
      proof: proofOf(randomBytes(32)),
      grantId: randomUUID(),
      device,
      ...overrides,
    },
    refreshTokenHash: sha256(token()),
    scopes: null,
    resources: null,
  };
}

describe('device grant', () => {
  it.each(['device', 'authorization'] as const)(
    'requires a proven sign-in to create a PAT from a CLI grant redeemed from a %s code',
    async kind => {
      const accountId = await insertAccount(owner);
      const session = await browserSession(accountId);
      const observedAt = new Date(Date.now() - 120_000);
      for (const provenAuthTime of [null, observedAt]) {
        const {
          rows: [browser],
        } = await owner.query<{ auth_time: Date }>(
          'UPDATE uts.browser_sessions SET proven_auth_time = $2 WHERE id = $1 RETURNING auth_time',
          [session.id, provenAuthTime]
        );
        let grantId: string;
        if (kind === 'device') {
          const { code, userCodeHash, deviceCodeId } = await deviceCode();
          expect(
            await signIn.decideDeviceCode({
              environment,
              userCodeHash,
              deviceCodeId,
              sessionTokenHash: session.hash,
              clientIp: network.clientIp,
              source: 'typed',
              approve: true,
            })
          ).toBe('approved');
          grantId = randomUUID();
          expect((await signIn.exchangeDeviceCode(exchangeInput(code, { grantId }))).outcome).toBe(
            'issued'
          );
        } else {
          const issued = await firstPartyGrant(accountId, undefined, null, {
            browserSessionId: session.id,
            authTime: browser.auth_time,
          });
          grantId = issued.grantId;
        }
        const { rows } = await owner.query<{ proven_auth_time: Date | null }>(
          `SELECT session.proven_auth_time FROM uts.refresh_grants AS grant_row
           JOIN uts.device_sessions AS session ON session.id = grant_row.device_session_id
           WHERE grant_row.id = $1`,
          [grantId]
        );
        expect(rows[0]?.proven_auth_time).toEqual(provenAuthTime);
        const pat = await new IdentityStore(app).transaction(tx =>
          createPat(
            tx,
            {
              environment,
              accountId,
              grantId,
              kid: tokenKid(3, 'A'.repeat(43)),
              name: 'CLI credential',
              tokenHash: randomBytes(32),
              lastFour: 'test',
              scope: 'uts:probe.read',
              orgId: null,
              lifetimeDays: 30,
            },
            null
          )
        );
        expect(pat.outcome).toBe(provenAuthTime === null ? 'gate_required' : 'created');
      }
    }
  );

  it('only renews expired account and network failure windows', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const ip = ownNetwork();
    const clientNetwork = `${ip(0)}/24`;
    await enterWrongCodes(session.hash, ip(1), 2);
    for (const [table, key, value] of [
      ['account_user_code_failures', 'account_id', accountId],
      ['network_user_code_failures', 'client_network', clientNetwork],
    ]) {
      await expect(
        app.query(`UPDATE uts.${table} SET failures = 1 WHERE ${key} = $1`, [value])
      ).rejects.toMatchObject({ code: '23514', constraint: 'sign_in_failure_window' });
      await expect(
        app.query(
          `UPDATE uts.${table} SET window_started_at = now() - interval '2 hours' WHERE ${key} = $1`,
          [value]
        )
      ).rejects.toMatchObject({ code: '23514', constraint: 'sign_in_failure_window' });
      await owner.query(
        `UPDATE uts.${table} SET window_started_at = now() - interval '2 hours' WHERE ${key} = $1`,
        [value]
      );
    }
    await enterWrongCodes(session.hash, ip(1), 1);
    expect(
      (
        await owner.query(
          `SELECT failures FROM uts.account_user_code_failures WHERE account_id = $1
       UNION ALL SELECT failures FROM uts.network_user_code_failures WHERE client_network = $2`,
          [accountId, clientNetwork]
        )
      ).rows
    ).toEqual([{ failures: 1 }, { failures: 1 }]);
  });

  it('stores a pending 10-minute code that names no account and writes no audit row', async () => {
    const { userCodeHash } = await deviceCode();
    const stored = await owner.query<{
      lifetime: number;
      status: string;
      account_id: string | null;
    }>(
      `SELECT extract(epoch FROM expires_at - created_at)::int AS lifetime, status, account_id
       FROM uts.device_codes WHERE user_code_hash = $1`,
      [userCodeHash]
    );
    expect(stored.rows).toEqual([{ lifetime: 600, status: 'pending', account_id: null }]);
    expect(
      await signIn.createDeviceCode({
        deviceCodeHash: sha256(token()),
        userCodeHash,
        clientId: 'kilo-cli',
        scopes: ['gateway:models.read'],
        orgId: null,
        network,
      })
    ).toEqual({ outcome: 'user_code_taken' });
  });

  it('refuses approval at the grant limit and keeps the code pending for a retry', async () => {
    const accountId = await insertAccount(owner);
    const existing = await firstPartyGrant(accountId);
    await owner.query(
      `INSERT INTO uts.refresh_grants (
         account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
         allowed_scopes, idle_expires_at, expires_at
       )
       SELECT account_id, device_session_id, client_id, client_class,
              sha256(uuid_send(gen_random_uuid())), dpop_jkt, allowed_scopes,
              idle_expires_at, expires_at
       FROM uts.refresh_grants CROSS JOIN generate_series(1, 29)
       WHERE id = $1`,
      [existing.grantId]
    );
    const session = await browserSession(accountId);
    const { userCodeHash, deviceCodeId } = await deviceCode();
    const decide = () =>
      signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      });
    expect(await decide()).toBe('grant_limit');
    const pending = await owner.query<{ status: string; gate_pass_id: string | null }>(
      'SELECT status, gate_pass_id FROM uts.device_codes WHERE id = $1',
      [deviceCodeId]
    );
    expect(pending.rows).toEqual([{ status: 'pending', gate_pass_id: null }]);
    // A freshly revoked grant still holds its slot for the 20-minute revocation-feed window;
    // once that window passes, the slot opens and the pending code can approve.
    await owner.query(
      `UPDATE uts.refresh_grants
       SET status = 'revoked', revoked_at = now() - interval '25 minutes', revoke_reason = 'user_revoke'
       WHERE id = $1`,
      [existing.grantId]
    );
    expect(await decide()).toBe('approved');
  });

  it('audits a device code that a mailbox move denies while its approval waits (B3-21)', async () => {
    const accountId = await insertAccount(owner);
    const value = token();
    const {
      rows: [{ id: sessionId }],
    } = await owner.query<{ id: string }>(
      `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
       VALUES ($1, $2, now(), '{email_code}', now() + interval '14 days', now() + interval '29 days')
       RETURNING id`,
      [accountId, sha256(value)]
    );
    const { userCodeHash, deviceCodeId } = await deviceCode();
    const blocker = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM uts.accounts WHERE id = $1 FOR UPDATE', [accountId]);
    let decided;
    try {
      decided = signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: sha256(value),
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      });
      // The approval read the live session and now waits for the account lock the move holds.
      await waitForLockWaiters(owner, pid, 1);
      await blocker.query(
        `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(),
           revoke_reason = 'scim_mailbox_move' WHERE id = $1`,
        [sessionId]
      );
      await blocker.query('COMMIT');
    } finally {
      await blocker.end();
    }
    expect(await decided).toBe('no_session');
    expect(
      (await owner.query('SELECT status FROM uts.device_codes WHERE id = $1', [deviceCodeId])).rows
    ).toEqual([{ status: 'denied' }]);
    const denied = (await auditRows(accountId)).filter(
      row => row.type === 'ai.kilo.uts.device_code.denied'
    );
    expect(denied).toHaveLength(1);
    expect(denied[0].event.data).toMatchObject({
      outcomeDetail: 'scim_mailbox_move',
      attributes: { deviceCodeId, sessionId },
    });
  });

  it('shows a pending code only to a live session, and allows an account 10 wrong codes per hour over all its sessions', async () => {
    const accountId = await insertAccount(owner);
    const {
      rows: [account],
    } = await owner.query<{ primary_email: string }>(
      'SELECT primary_email FROM uts.accounts WHERE id = $1',
      [accountId]
    );
    const first = await browserSession(accountId);
    const second = await browserSession(accountId);
    const { userCodeHash, deviceCodeId } = await deviceCode();
    const read = (sessionHash: Buffer, clientIp: string | null = ownNetwork()(1)) =>
      signIn.readDeviceCode({ userCodeHash, sessionTokenHash: sessionHash, clientIp, rpId: RP_ID });
    expect(await read(randomBytes(32))).toEqual({ outcome: 'no_session' });
    expect(await read(first.hash)).toMatchObject({
      outcome: 'pending',
      accountEmail: account.primary_email,
      clientId: 'kilo-cli',
      scopes: ['gateway:models.read', 'kilo-chat:messages.read'],
      userAgent: 'test browser',
      country: 'DE',
      city: 'Berlin',
    });
    // Each from its own network, so only the account's count can stop them.
    await enterWrongCodes(first.hash, ownNetwork()(1), 5);
    await enterWrongCodes(second.hash, ownNetwork()(1), 4);
    const withoutAddress = await signIn.readDeviceCode({
      userCodeHash: randomBytes(32),
      sessionTokenHash: second.hash,
      clientIp: null,
      rpId: RP_ID,
    });
    expect(withoutAddress.outcome).toBe('unknown_code');
    const third = await browserSession(accountId);
    expect((await read(third.hash)).outcome).toBe('too_many_attempts');
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: third.hash,
        clientIp: ownNetwork()(1),
        source: 'typed',
        approve: true,
      })
    ).toBe('too_many_attempts');
    const counted = await owner.query<{ failures: number }>(
      'SELECT failures FROM uts.account_user_code_failures WHERE account_id = $1',
      [accountId]
    );
    expect(counted.rows).toEqual([{ failures: 10 }]);
    await owner.query(
      `UPDATE uts.account_user_code_failures SET window_started_at = now() - interval '61 minutes'
       WHERE account_id = $1`,
      [accountId]
    );
    expect((await read(third.hash)).outcome).toBe('pending');
  });

  it('names the session state the approval decision will check', async () => {
    const accountId = await insertAccount(owner);
    const fresh = await browserSession(accountId, 2);
    const stale = await browserSession(accountId, 30);
    const other = await browserSession(accountId, 2);
    const { userCodeHash } = await deviceCode();
    const read = (session: { hash: Buffer }, rpId = RP_ID) =>
      signIn.readDeviceCode({ userCodeHash, sessionTokenHash: session.hash, clientIp: null, rpId });
    expect(await read(fresh)).toMatchObject({
      outcome: 'pending',
      recent: true,
      sso: false,
      hasPasskey: false,
      hasFreshStepUp: false,
    });
    expect(await read(stale)).toMatchObject({ outcome: 'pending', recent: false, sso: false });
    // The passkey counts only for the relying party the approval page was rendered for.
    const passkey = await storedPasskey(accountId);
    expect(await read(stale)).toMatchObject({ hasPasskey: true });
    expect(await read(stale, 'another.example')).toMatchObject({ hasPasskey: false });
    // A gate step-up of this session counts; another session's does not.
    await owner.query(
      `INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id, expires_at)
       VALUES ($1, $2, 'gate', $3, now() + interval '10 minutes')`,
      [accountId, stale.id, passkey.id]
    );
    expect(await read(stale)).toMatchObject({ hasFreshStepUp: true });
    expect(await read(other)).toMatchObject({ hasFreshStepUp: false });
    // The freshness window is the shared Tier B re-authentication interval, not a copied literal.
    const predicate = new PgDialect().sqlToQuery(freshGateStepUp(accountId, stale.id));
    expect(predicate.sql).toMatch(/completed_at" > now\(\) - make_interval\(secs => \$\d+\)/);
    expect(predicate.params).toContain(UTS_BROWSER_REAUTH_MAX_AGE_SECONDS);
    // A step-up completed outside the shared Tier B re-authentication window is not fresh,
    // even while its own expiry is still in the future. The table's ten-minute lifetime check
    // would otherwise require it to be expired already, hiding the freshness boundary.
    await owner.query('ALTER TABLE uts.step_ups DROP CONSTRAINT step_ups_lifetime');
    try {
      await owner.query(
        `UPDATE uts.step_ups SET completed_at = now() - interval '11 minutes'
         WHERE browser_session_id = $1 AND purpose = 'gate'`,
        [stale.id]
      );
      expect(await read(stale)).toMatchObject({ hasFreshStepUp: false });
    } finally {
      await owner.query(
        `DELETE FROM uts.step_ups WHERE browser_session_id = $1 AND purpose = 'gate'`,
        [stale.id]
      );
      await owner.query(
        `ALTER TABLE uts.step_ups ADD CONSTRAINT step_ups_lifetime CHECK (
           expires_at > completed_at AND expires_at <= completed_at + interval '10 minutes'
         )`
      );
    }
  });

  it('reads the entry page’s live session and the state its SSO start checks', async () => {
    const accountId = await insertAccount(owner);
    const {
      rows: [account],
    } = await owner.query<{ primary_email: string }>(
      'SELECT primary_email FROM uts.accounts WHERE id = $1',
      [accountId]
    );
    const fresh = await browserSession(accountId, 2);
    const stale = await browserSession(accountId, 30);
    const passkey = await storedPasskey(accountId);
    expect(await signIn.readDeviceEntrySession(randomBytes(32), RP_ID)).toBeNull();
    // Every live session now reads its approval state: a passkey for this relying party exists
    // (stored above), and no fresh gate step-up was completed for either session.
    expect(await signIn.readDeviceEntrySession(fresh.hash, RP_ID)).toEqual({
      accountId,
      sessionId: fresh.id,
      accountEmail: account.primary_email,
      recent: true,
      sso: false,
      approval: { hasPasskey: true, hasFreshStepUp: false },
    });
    expect(await signIn.readDeviceEntrySession(stale.hash, RP_ID)).toMatchObject({
      recent: false,
      sso: false,
      approval: { hasPasskey: true, hasFreshStepUp: false },
    });
    // The SSO shape requires the session's amr to name SSO with its connection, and the
    // connection must still be the live authority the session proved through (B3-C2).
    const ssoOrgId = randomUUID();
    const ssoConnection = authorityFixture.connection(ssoOrgId, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `org_${randomUUID()}`,
    });
    authorityFixture.domain(ssoOrgId, `${ssoOrgId.slice(0, 8)}.example.test`);
    await owner.query(
      `UPDATE uts.browser_sessions
       SET sso_connection_id = $2, sso_organization_id = $3, amr = '{sso}'::uts.auth_method[]
       WHERE id = $1`,
      [stale.id, ssoConnection.workosConnectionId, ssoConnection.workosOrganizationId]
    );
    // The passkey counts only for the relying party the entry page was rendered for.
    expect(await signIn.readDeviceEntrySession(stale.hash, RP_ID)).toMatchObject({
      recent: false,
      sso: true,
      approval: { hasPasskey: true, hasFreshStepUp: false },
    });
    expect(await signIn.readDeviceEntrySession(stale.hash, 'another.example')).toMatchObject({
      approval: { hasPasskey: false, hasFreshStepUp: false },
    });
    // A gate step-up of this session counts; another session's does not.
    await owner.query(
      `INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id, expires_at)
       VALUES ($1, $2, 'gate', $3, now() + interval '10 minutes')`,
      [accountId, stale.id, passkey.id]
    );
    expect(await signIn.readDeviceEntrySession(stale.hash, RP_ID)).toMatchObject({
      approval: { hasPasskey: true, hasFreshStepUp: true },
    });
    expect(await signIn.readDeviceEntrySession(fresh.hash, RP_ID)).toMatchObject({
      approval: { hasPasskey: true, hasFreshStepUp: false },
    });
    // A revoked session reads nothing, as the code page's own lookup does.
    await owner.query(
      `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out' WHERE id = $1`,
      [stale.id]
    );
    expect(await signIn.readDeviceEntrySession(stale.hash, RP_ID)).toBeNull();
  });

  it('does not renew the issuer session on passive entry-page reads', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId, 2);
    await owner.query(
      `UPDATE uts.browser_sessions
       SET last_seen_at = now() - interval '10 minutes',
         idle_expires_at = now() + interval '1 day' WHERE id = $1`,
      [session.id]
    );
    expect(await signIn.readDeviceEntrySession(session.hash, RP_ID)).toMatchObject({
      accountId,
      recent: true,
    });
    const {
      rows: [stored],
    } = await owner.query<{ seen: number; idle: number }>(
      `SELECT extract(epoch FROM now() - last_seen_at)::int AS seen,
              extract(epoch FROM idle_expires_at - now())::int AS idle
       FROM uts.browser_sessions WHERE id = $1`,
      [session.id]
    );
    // Passive GET reads must not extend idle_expires_at or touch last_seen_at.
    expect(stored.seen).toBeGreaterThanOrEqual(595);
    expect(stored.idle).toBeLessThan(2 * 24 * 60 * 60);
  });

  it('allows a client network 30 wrong codes per hour over all its accounts', async () => {
    const host = ownNetwork();
    const { userCodeHash } = await deviceCode();
    // Four accounts, none at its own limit of 10, spend the network's 30 from three addresses.
    for (const [index, count] of [9, 9, 9, 3].entries()) {
      const session = await browserSession(await insertAccount(owner));
      await enterWrongCodes(session.hash, host(index + 1), count);
    }
    const fresh = await browserSession(await insertAccount(owner));
    const read = (clientIp: string) =>
      signIn.readDeviceCode({ userCodeHash, sessionTokenHash: fresh.hash, clientIp, rpId: RP_ID });
    expect((await read(host(200))).outcome).toBe('too_many_attempts');
    expect((await read(ownNetwork()(200))).outcome).toBe('pending');
    const counted = await owner.query<{ network: string; failures: number }>(
      `SELECT client_network::text AS network, failures FROM uts.network_user_code_failures
       WHERE client_network = $1::inet`,
      [`${host(0)}/24`]
    );
    expect(counted.rows).toEqual([{ network: `${host(0)}/24`, failures: 30 }]);
    const [networks] = await new IdentityStore(app).drizzle(tx =>
      tx
        .select({
          v4: sql<string>`${clientNetwork('192.0.2.77')}::text`,
          v6: sql<string>`${clientNetwork('2001:db8:1:2::5')}::text`,
          none: sql<string | null>`${clientNetwork(null)}::text`,
        })
        .from(sql`(select 1) as one`)
    );
    expect(networks).toEqual({ v4: '192.0.2.0/24', v6: '2001:db8:1::/48', none: null });
  });

  it.each(['account', 'network'] as const)(
    'admits exactly one concurrent wrong lookup for the last %s attempt',
    async limit => {
      const { userCodeHash } = await deviceCode();
      const account = await insertAccount(owner);
      const first = await browserSession(account);
      const second = await browserSession(
        limit === 'account' ? account : await insertAccount(owner)
      );
      const host = ownNetwork();
      const clientIp = limit === 'account' ? null : host(1);
      const counter =
        limit === 'account'
          ? { table: 'account_user_code_failures', key: 'account_id', id: account, max: 10 }
          : {
              table: 'network_user_code_failures',
              key: 'client_network',
              id: host(0) + '/24',
              max: 30,
            };
      await owner.query(
        `INSERT INTO uts.${counter.table} (${counter.key}, failures, window_started_at) VALUES ($1, $2, now())`,
        [counter.id, counter.max - 1]
      );
      const firstLookup = await signIn.readDeviceCode({
        userCodeHash,
        sessionTokenHash: first.hash,
        clientIp,
        rpId: RP_ID,
      });
      expect(firstLookup.outcome).toBe('pending');

      const blocker = await db.connectAsOwner();
      const {
        rows: [{ pid }],
      } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const connections = await Promise.all([db.connect('uts_app_a'), db.connect('uts_app_a')]);
      await blocker.query('BEGIN');
      await blocker.query(
        `SELECT failures FROM uts.${counter.table} WHERE ${counter.key} = $1 FOR UPDATE`,
        [counter.id]
      );
      const guesses = Promise.all(
        connections.map((connection, index) =>
          identityStoreSignIn(new IdentityStore(connection), authorityFixture.sso).readDeviceCode({
            userCodeHash: randomBytes(32),
            sessionTokenHash: index === 0 ? first.hash : second.hash,
            clientIp,
            rpId: RP_ID,
          })
        )
      );
      try {
        await waitForLockWaiters(owner, pid, 2);
      } finally {
        await blocker.query('ROLLBACK');
      }
      expect((await guesses).map(result => result.outcome).sort()).toEqual([
        'too_many_attempts',
        'unknown_code',
      ]);
      const { rows } = await owner.query(
        `SELECT failures FROM uts.${counter.table} WHERE ${counter.key} = $1`,
        [counter.id]
      );
      expect(rows).toEqual([{ failures: counter.max }]);
    }
  );

  it('reserves absent user-code counter rows before comparing the code', async () => {
    const account = await insertAccount(owner);
    const host = ownNetwork();
    const clientIp = host(1);
    const network = `${host(0)}/24`;
    const blocker = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    await blocker.query(
      `INSERT INTO uts.account_user_code_failures (account_id, failures, window_started_at)
       VALUES ($1, 1, now())`,
      [account]
    );
    const connection = await db.connect('uts_app_a');
    let lookups = 0;
    const guess = new IdentityStore(connection).transaction(tx =>
      checkUserCode(tx, account, clientIp, async () => {
        lookups++;
        return [];
      })
    );
    try {
      await waitForLockWaiters(owner, pid, 1);
      expect(lookups).toBe(0);
    } finally {
      await blocker.query('COMMIT');
    }
    await expect(guess).resolves.toEqual({ outcome: 'unknown_code' });
    expect(lookups).toBe(1);
    const { rows } = await owner.query<{ failures: number }>(
      `SELECT failures FROM uts.account_user_code_failures WHERE account_id = $1`,
      [account]
    );
    expect(rows).toEqual([{ failures: 2 }]);
    const { rows: networkRows } = await owner.query<{ failures: number }>(
      `SELECT failures FROM uts.network_user_code_failures WHERE client_network = $1::inet`,
      [network]
    );
    expect(networkRows).toEqual([{ failures: 1 }]);
  });

  it('undoes the account reservation when the network counter refuses the attempt', async () => {
    const account = await insertAccount(owner);
    const host = ownNetwork();
    const network = `${host(0)}/24`;
    const blocker = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    await blocker.query(
      `INSERT INTO uts.network_user_code_failures (client_network, failures, window_started_at)
       VALUES ($1::inet, 30, now())`,
      [network]
    );
    const connection = await db.connect('uts_app_a');
    let lookups = 0;
    const guess = new IdentityStore(connection).transaction(tx =>
      checkUserCode(tx, account, host(1), async () => {
        lookups++;
        return [];
      })
    );
    try {
      await waitForLockWaiters(owner, pid, 1);
      expect(lookups).toBe(0);
    } finally {
      await blocker.query('COMMIT');
    }
    await expect(guess).resolves.toEqual({ outcome: 'too_many_attempts' });
    expect(lookups).toBe(0);
    const { rows: accountRows } = await owner.query<{ failures: number }>(
      `SELECT failures FROM uts.account_user_code_failures WHERE account_id = $1`,
      [account]
    );
    expect(accountRows).toEqual([]);
    const { rows: networkRows } = await owner.query<{ failures: number }>(
      `SELECT failures FROM uts.network_user_code_failures WHERE client_network = $1::inet`,
      [network]
    );
    expect(networkRows).toEqual([{ failures: 30 }]);
  });

  it.each([
    { label: 'hit', failures: 1, row: { id: 'row-1' }, outcome: 'found' as const },
    { label: 'refusal', failures: 10, row: undefined, outcome: 'too_many_attempts' as const },
  ])(
    'releases user-code counter locks after a $label while the transaction stays open',
    async ({ failures, row, outcome }) => {
      const account = await insertAccount(owner);
      const host = ownNetwork();
      const network = `${host(0)}/24`;
      await owner.query(
        `INSERT INTO uts.account_user_code_failures (account_id, failures, window_started_at)
         VALUES ($1, $2, now())`,
        [account, failures]
      );
      await owner.query(
        `INSERT INTO uts.network_user_code_failures (client_network, failures, window_started_at)
         VALUES ($1::inet, $2, now())`,
        [network, failures]
      );
      const first = await db.connect('uts_app_a');
      const other = await db.connect('uts_app_a');
      const checked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let checkedOutcome: string | undefined;
      const running = new IdentityStore(first).transaction(async tx => {
        const result = await checkUserCode(tx, account, host(1), async () =>
          row === undefined ? [] : [row]
        );
        checkedOutcome = result.outcome;
        checked.resolve();
        await release.promise;
        return result;
      });
      try {
        await checked.promise;
        expect(checkedOutcome).toBe(outcome);
        await expect(
          new IdentityStore(other).transaction(async tx => {
            await tx.execute(sql`
              SELECT failures FROM uts.account_user_code_failures
              WHERE account_id = ${account}
              FOR UPDATE NOWAIT
            `);
            await tx.execute(sql`
              SELECT failures FROM uts.network_user_code_failures
              WHERE client_network = ${network}::inet
              FOR UPDATE NOWAIT
            `);
          })
        ).resolves.toBeUndefined();
      } finally {
        release.resolve();
      }
      await expect(running).resolves.toEqual(
        outcome === 'found' ? { outcome: 'found', row } : { outcome: 'too_many_attempts' }
      );
      const { rows: accountRows } = await owner.query<{ failures: number }>(
        `SELECT failures FROM uts.account_user_code_failures WHERE account_id = $1`,
        [account]
      );
      const { rows: networkRows } = await owner.query<{ failures: number }>(
        `SELECT failures FROM uts.network_user_code_failures WHERE client_network = $1::inet`,
        [network]
      );
      expect(accountRows).toEqual([{ failures }]);
      expect(networkRows).toEqual([{ failures }]);
    }
  );

  it('grows the interval by 5 seconds on a fresh first-party slow_down poll, while a replayed proof stays read-only', async () => {
    const { code } = await deviceCode();
    expect((await signIn.exchangeDeviceCode(exchangeInput(code))).outcome).toBe(
      'authorization_pending'
    );
    const pollState = async () =>
      (
        await owner.query<{ last_polled_at: Date; poll_interval_seconds: number }>(
          'SELECT last_polled_at, poll_interval_seconds FROM uts.device_codes WHERE device_code_hash = $1',
          [sha256(code)]
        )
      ).rows[0];
    const before = await pollState();
    expect(before.poll_interval_seconds).toBe(5);
    // First early poll with a fresh proof spends the proof and grows the interval by 5s (RFC 8628 §3.5).
    const early = exchangeInput(code, { proof: proofOf(randomBytes(32)) });
    expect((await signIn.exchangeDeviceCode(early)).outcome).toBe('slow_down');
    const afterFirst = await pollState();
    expect(afterFirst.poll_interval_seconds).toBe(10);
    // Repeating the same spent proof is read-only: no further interval growth.
    expect((await signIn.exchangeDeviceCode(early)).outcome).toBe('slow_down');
    expect(await pollState()).toEqual(afterFirst);
    // Once due, a fresh proof is consumed once and its replay is refused.
    await owner.query(
      `UPDATE uts.device_codes SET last_polled_at = now() - interval '61 seconds'
       WHERE device_code_hash = $1`,
      [sha256(code)]
    );
    const due = exchangeInput(code, { proof: proofOf(randomBytes(32)) });
    expect((await signIn.exchangeDeviceCode(due)).outcome).toBe('authorization_pending');
    await owner.query(
      `UPDATE uts.device_codes SET last_polled_at = now() - interval '61 seconds'
       WHERE device_code_hash = $1`,
      [sha256(code)]
    );
    expect((await signIn.exchangeDeviceCode(due)).outcome).toBe('dpop_replay');
  });

  it('grows the interval by 5 seconds for a third-party poll inside the interval', async () => {
    const { code } = await deviceCode();
    expect(
      (await signIn.exchangeDeviceCode({ ...exchangeInput(code), firstParty: undefined })).outcome
    ).toBe('authorization_pending');
    expect(
      (await signIn.exchangeDeviceCode({ ...exchangeInput(code), firstParty: undefined })).outcome
    ).toBe('slow_down');
    const stored = await owner.query<{ poll_interval_seconds: number }>(
      'SELECT poll_interval_seconds FROM uts.device_codes WHERE device_code_hash = $1',
      [sha256(code)]
    );
    expect(stored.rows[0].poll_interval_seconds).toBe(10);
  });

  it('consumes the DPoP proof of a live pending poll, and spends none on an unknown code', async () => {
    const { code } = await deviceCode();
    const jkt = randomBytes(32);
    const poll = exchangeInput(code, { proof: proofOf(jkt) });
    expect((await signIn.exchangeDeviceCode(poll)).outcome).toBe('authorization_pending');
    // B3-C12: an early poll with a spent proof still answers slow_down, but read-only: it must
    // not move `lastPolledAt` or grow the interval (a captured proof cannot mutate poll state).
    const pollState = async () =>
      (
        await owner.query<{ last_polled_at: Date; poll_interval_seconds: number }>(
          'SELECT last_polled_at, poll_interval_seconds FROM uts.device_codes WHERE device_code_hash = $1',
          [sha256(code)]
        )
      ).rows[0];
    const beforeEarlyReplay = await pollState();
    expect((await signIn.exchangeDeviceCode(poll)).outcome).toBe('slow_down');
    expect(await pollState()).toEqual(beforeEarlyReplay);
    await owner.query(
      `UPDATE uts.device_codes SET last_polled_at = now() - interval '61 seconds'
       WHERE device_code_hash = $1`,
      [sha256(code)]
    );
    const before = await owner.query(
      'SELECT last_polled_at, poll_interval_seconds FROM uts.device_codes WHERE device_code_hash = $1',
      [sha256(code)]
    );
    expect((await signIn.exchangeDeviceCode(poll)).outcome).toBe('dpop_replay');
    const after = await owner.query(
      'SELECT last_polled_at, poll_interval_seconds FROM uts.device_codes WHERE device_code_hash = $1',
      [sha256(code)]
    );
    expect(after.rows).toEqual(before.rows);

    // An unknown code allocates no replay row, so the same proof still serves a real poll.
    const proof = proofOf(jkt);
    expect((await signIn.exchangeDeviceCode(exchangeInput(token(), { proof }))).outcome).toBe(
      'invalid_grant'
    );
    const live = await deviceCode();
    expect((await signIn.exchangeDeviceCode(exchangeInput(live.code, { proof }))).outcome).toBe(
      'authorization_pending'
    );
  });

  it('takes the shared subject lock before the code row, so a reset wins without a deadlock', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const { code, userCodeHash, deviceCodeId } = await deviceCode();
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');
    const stale = await deviceCode();
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash: stale.userCodeHash,
        deviceCodeId: stale.deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');
    const jkt = randomBytes(32);
    const grantId = randomUUID();
    const blocker = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    await blocker.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || $1::text, 0))`,
      [accountId]
    );
    const redemption = (async () => {
      const connection = await db.connect('uts_app_a');
      try {
        return await identityStoreSignIn(new IdentityStore(connection), authorityFixture.sso, {
          freshOrgs: authorityFixture.orgs,
        }).exchangeDeviceCode(exchangeInput(code, { proof: proofOf(jkt), grantId }));
      } finally {
        await connection.end();
      }
    })();
    try {
      // The exchange waits on the subject lock, never on the code row the reset will walk.
      await waitForLockWaiters(owner, pid, 1);
      await blocker.query('UPDATE uts.accounts SET revoked_before = now() WHERE id = $1', [
        accountId,
      ]);
      await blocker.query(
        `UPDATE uts.device_codes SET status = 'denied', denied_at = now(), approved_at = NULL,
           gate_pass_id = NULL, auth_time = NULL, amr = NULL WHERE device_code_hash = $1`,
        [sha256(code)]
      );
    } finally {
      await blocker.query('COMMIT');
      await blocker.end();
    }
    expect(await redemption).toMatchObject({ outcome: 'access_denied' });
    const minted = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.refresh_grants WHERE account_id = $1',
      [accountId]
    );
    expect(minted.rows).toEqual([{ count: 0 }]);

    // A second approved row whose auth_time predates the reset never mints, even if it was not
    // yet swept to denied (exercises the subjectIsUnrevoked fence directly).
    expect(
      await signIn.exchangeDeviceCode(
        exchangeInput(stale.code, { proof: proofOf(jkt), grantId: randomUUID() })
      )
    ).toMatchObject({ outcome: 'invalid_grant' });
  });

  it('approves only with a recent sign-in or a passkey step-up of the session (tier B)', async () => {
    const accountId = await insertAccount(owner);
    const stale = await browserSession(accountId, 20);
    const { code, userCodeHash, deviceCodeId } = await deviceCode();
    const decide = (sessionHash: Buffer, hash = userCodeHash, id = deviceCodeId) =>
      signIn.decideDeviceCode({
        environment,
        userCodeHash: hash,
        deviceCodeId: id,
        sessionTokenHash: sessionHash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      });
    expect(await decide(stale.hash)).toBe('gate_required');
    expect(await auditTypes(accountId)).toEqual(['ai.kilo.uts.gate.refused']);

    const passkey = await storedPasskey(accountId);
    await owner.query(
      `INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id, expires_at)
       VALUES ($1, $2, 'gate', $3, now() + interval '10 minutes')`,
      [accountId, stale.id, passkey.id]
    );
    expect(await decide(stale.hash)).toBe('approved');
    expect(await decide(stale.hash)).toBe('unknown_code');

    const approved = await owner.query<{
      status: string;
      amr: string;
      satisfied_by: string;
      pass_status: string;
      tier: string;
    }>(
      `SELECT code.status, code.amr::text, pass.satisfied_by::text, pass.status AS pass_status, pass.tier
       FROM uts.device_codes AS code JOIN uts.gate_passes AS pass ON pass.id = code.gate_pass_id
       WHERE code.device_code_hash = $1`,
      [sha256(code)]
    );
    expect(approved.rows).toEqual([
      {
        status: 'approved',
        amr: '{oauth,passkey,device_grant}',
        satisfied_by: '{passkey}',
        pass_status: 'consumed',
        tier: 'b',
      },
    ]);
    const notices = await owner.query<{ kind: string; details: unknown }>(
      'SELECT kind, details FROM uts.notices WHERE account_id = $1',
      [accountId]
    );
    expect(notices.rows).toEqual([
      {
        kind: 'device_sign_in_approved',
        details: { clientId: 'kilo-cli', country: 'DE', city: 'Berlin' },
      },
    ]);

    const fresh = await browserSession(accountId);
    const second = await deviceCode();
    expect(await decide(fresh.hash, second.userCodeHash, second.deviceCodeId)).toBe('approved');
    const pass = await owner.query<{ satisfied_by: string }>(
      `SELECT pass.satisfied_by::text FROM uts.device_codes AS code
       JOIN uts.gate_passes AS pass ON pass.id = code.gate_pass_id WHERE code.device_code_hash = $1`,
      [sha256(second.code)]
    );
    expect(pass.rows[0].satisfied_by).toBe('{recent_sign_in}');
  });

  it('needs a passkey step-up for a code that came in a link, whatever the sign-in age', async () => {
    const accountId = await insertAccount(owner);
    const fresh = await browserSession(accountId);
    const { code, userCodeHash, deviceCodeId } = await deviceCode();
    const decideLinked = () =>
      signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: fresh.hash,
        clientIp: network.clientIp,
        source: 'link',
        approve: true,
      });
    expect(await decideLinked()).toBe('gate_required');
    const refusals = await auditRows(accountId);
    expect(refusals.map(row => row.type)).toEqual(['ai.kilo.uts.gate.refused']);
    expect(JSON.stringify(refusals[0].event)).toContain('passkey check required for a linked code');

    const passkey = await storedPasskey(accountId);
    const { hash } = await challenge('step_up', fresh.hash);
    expect(
      await signIn.completeStepUp({
        environment,
        challengeHash: hash,
        sessionTokenHash: fresh.hash,
        passkeyId: passkey.id,
        previousCount: 0n,
        newCount: 0n,
        backedUp: false,
        purpose: 'generic',
      })
    ).toMatchObject({ outcome: 'completed' });
    expect(await decideLinked()).toBe('approved');
    const pass = await owner.query<{ satisfied_by: string }>(
      `SELECT pass.satisfied_by::text FROM uts.device_codes AS code
       JOIN uts.gate_passes AS pass ON pass.id = code.gate_pass_id WHERE code.device_code_hash = $1`,
      [sha256(code)]
    );
    expect(pass.rows[0].satisfied_by).toBe('{passkey}');
  });

  it('decides only the pending row the approval page named when a short code is reused', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const userCodeHash = randomBytes(32);
    const create = async (code: string) => {
      expect(
        await signIn.createDeviceCode({
          deviceCodeHash: sha256(code),
          userCodeHash,
          clientId: 'kilo-cli',
          scopes: ['gateway:models.read'],
          orgId: null,
          network: { ...network, clientIp: `10.${randomBytes(3).join('.')}` },
        })
      ).toMatchObject({ outcome: 'created' });
      const {
        rows: [{ id }],
      } = await owner.query<{ id: string }>(
        'SELECT id FROM uts.device_codes WHERE device_code_hash = $1',
        [sha256(code)]
      );
      return id;
    };
    const decide = (deviceCodeId: string, approve: boolean) =>
      signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve,
      });
    const oldCode = await create(token());
    // The maintenance sweep drops the expired row; a later request reuses the short code.
    await owner.query('DELETE FROM uts.device_codes WHERE id = $1', [oldCode]);
    const currentCode = await create(token());
    expect(await decide(oldCode, true)).toBe('unknown_code');
    expect(await decide(oldCode, false)).toBe('unknown_code');
    const pending = await owner.query<{ status: string }>(
      'SELECT status FROM uts.device_codes WHERE id = $1',
      [currentCode]
    );
    expect(pending.rows).toEqual([{ status: 'pending' }]);
    expect(await decide(currentCode, true)).toBe('approved');
  });

  it('issues a DPoP-bound desktop grant once, lets the same poll retry, and revokes only on proven reuse', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const { code, userCodeHash, deviceCodeId } = await deviceCode();
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');

    const jkt = randomBytes(32);
    const grantId = randomUUID();
    const first = exchangeInput(code, { proof: proofOf(jkt), grantId });
    const issued = await signIn.exchangeDeviceCode(first);
    expect(issued).toMatchObject({
      outcome: 'issued',
      subjectId: accountId,
      amr: ['oauth', 'device_grant'],
      scopes: ['gateway:models.read', 'kilo-chat:messages.read'],
    });
    if (issued.outcome !== 'issued') throw new Error('expected tokens');
    expect(issued.tokenIds).toHaveLength(2);
    if (issued.refreshExpiresAt === null) throw new Error('expected a refresh deadline');
    expect(Math.round((issued.refreshExpiresAt.getTime() - Date.now()) / 86_400_000)).toBe(30);

    const grant = await owner.query<{
      client_class: string;
      idle: number;
      max: number;
      platform: string;
    }>(
      `SELECT grant_row.client_class,
              round(extract(epoch FROM grant_row.idle_expires_at - grant_row.created_at) / 86400)::int AS idle,
              round(extract(epoch FROM grant_row.expires_at - grant_row.created_at) / 86400)::int AS max,
              session.platform
       FROM uts.refresh_grants AS grant_row
       JOIN uts.device_sessions AS session ON session.id = grant_row.device_session_id
       WHERE grant_row.id = $1 AND grant_row.dpop_jkt = $2`,
      [grantId, jkt]
    );
    expect(grant.rows).toEqual([
      { client_class: 'desktop', idle: 30, max: 180, platform: 'linux' },
    ]);

    // Another key presenting the consumed code proves nothing about the legitimate
    // exchange: whoever learned only the device code string cannot revoke the grant.
    expect((await signIn.exchangeDeviceCode(exchangeInput(code, { grantId }))).outcome).toBe(
      'invalid_grant'
    );
    const untouched = await owner.query<{ status: string; feed: number }>(
      `SELECT grant_row.status,
              (SELECT count(*)::int FROM uts.revocations WHERE kind = 'grant' AND subject_id = $1) AS feed
       FROM uts.refresh_grants AS grant_row WHERE grant_row.id = $1::uuid`,
      [grantId]
    );
    expect(untouched.rows).toEqual([{ status: 'active', feed: 0 }]);

    // Replaying the exact spent DPoP proof returns dpop_replay without revoking the grant.
    expect(await signIn.exchangeDeviceCode(first)).toEqual({
      outcome: 'dpop_replay',
      feedEntries: [],
    });
    const stillActive = await owner.query<{ status: string }>(
      `SELECT status FROM uts.refresh_grants WHERE id = $1::uuid`,
      [grantId]
    );
    expect(stillActive.rows).toEqual([{ status: 'active' }]);

    // Every device code is strictly single-use: a fresh proof under the bound key revokes the grant.
    expect(
      (await signIn.exchangeDeviceCode(exchangeInput(code, { proof: proofOf(jkt), grantId })))
        .outcome
    ).toBe('invalid_grant');
    const revoked = await owner.query<{ status: string; feed: number }>(
      `SELECT grant_row.status,
              (SELECT count(*)::int FROM uts.revocations WHERE kind = 'grant' AND subject_id = $1) AS feed
       FROM uts.refresh_grants AS grant_row WHERE grant_row.id = $1::uuid`,
      [grantId]
    );
    expect(revoked.rows).toEqual([{ status: 'revoked', feed: 1 }]);
    const rows = await auditRows(accountId);
    expect(rows.map(row => row.type)).toEqual([
      'ai.kilo.uts.device_code.approved',
      'ai.kilo.uts.grant.created',
      'ai.kilo.uts.device_code.reused',
    ]);
    expect(rows[1].event.data.attributes).toMatchObject({
      grantType: 'device_code',
      grantId,
      tokenRefs: issued.tokenIds,
    });
  });

  it('refuses a first exchange whose approving browser session has ended, and creates no grant', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const { code, userCodeHash, deviceCodeId } = await deviceCode();
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');
    // The approving browser signs out before the device polls: the approval must not
    // redeem into a new long-lived grant.
    await owner.query(
      `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out' WHERE id = $1`,
      [session.id]
    );
    expect((await signIn.exchangeDeviceCode(exchangeInput(code))).outcome).toBe('invalid_grant');
    const grants = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.refresh_grants WHERE account_id = $1',
      [accountId]
    );
    expect(grants.rows).toEqual([{ count: 0 }]);
    const stored = await owner.query<{ status: string }>(
      'SELECT status FROM uts.device_codes WHERE id = $1',
      [deviceCodeId]
    );
    expect(stored.rows).toEqual([{ status: 'approved' }]);
  });

  it('does not renew the browser session on the passive device entry read', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    await owner.query(
      `UPDATE uts.browser_sessions SET last_seen_at = now() - interval '6 minutes',
              idle_expires_at = now() + interval '13 days' WHERE id = $1`,
      [session.id]
    );
    expect(await signIn.readDeviceEntrySession(session.hash, RP_ID)).toMatchObject({
      accountId,
      sessionId: session.id,
    });
    const stored = await owner.query<{ age: number; idle_days: number }>(
      `SELECT extract(epoch FROM now() - last_seen_at)::int AS age,
              round(extract(epoch FROM idle_expires_at - now()) / 86400)::int AS idle_days
       FROM uts.browser_sessions WHERE id = $1`,
      [session.id]
    );
    // A renewal would have moved the last sighting to now and the idle deadline to 14 days.
    expect(stored.rows[0].age).toBeGreaterThan(300);
    expect(stored.rows[0].idle_days).toBe(13);
  });

  it('records the approving session’s SSO organization and returns it for the sso_org claim', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const ssoOrg = randomUUID();
    const organization = `org_${randomUUID()}`;
    const ssoConn = authorityFixture.connection(ssoOrg, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: organization,
    });
    authorityFixture.domain(ssoOrg, `${ssoOrg.slice(0, 8)}.example.test`);
    await owner.query(
      `UPDATE uts.browser_sessions SET amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3
       WHERE id = $1`,
      [session.id, ssoConn.workosConnectionId, organization]
    );
    const { code, userCodeHash, deviceCodeId } = await deviceCode();
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');

    const jkt = randomBytes(32);
    const grantId = randomUUID();
    const issued = await signIn.exchangeDeviceCode(
      exchangeInput(code, { proof: proofOf(jkt), grantId })
    );
    if (issued.outcome !== 'issued') throw new Error('expected tokens');
    expect(issued.ssoOrganizationId).toBe(organization);
    const stored = await owner.query<{ sso_organization_id: string | null }>(
      `SELECT session.sso_organization_id FROM uts.refresh_grants AS grant_row
       JOIN uts.device_sessions AS session ON session.id = grant_row.device_session_id
       WHERE grant_row.id = $1`,
      [grantId]
    );
    expect(stored.rows[0]?.sso_organization_id).toBe(organization);

    // The claim is emitted only while the switch is on.
    const nowSeconds = Math.floor(Date.now() / 1000);
    expect(
      accessTokenClaims(claimConfig, 'kilo-cli', grantId, issued, nowSeconds)[0]
    ).not.toHaveProperty('sso_org');
    expect(
      accessTokenClaims(
        { ...claimConfig, emitSsoOrgClaim: true },
        'kilo-cli',
        grantId,
        issued,
        nowSeconds
      )[0]
    ).toMatchObject({ sso_org: organization });
  });

  it('answers access_denied for a denied code and expired_token for an expired one', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const denied = await deviceCode();
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash: denied.userCodeHash,
        deviceCodeId: denied.deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: false,
      })
    ).toBe('denied');
    expect((await signIn.exchangeDeviceCode(exchangeInput(denied.code))).outcome).toBe(
      'access_denied'
    );
    expect(await auditTypes(accountId)).toEqual(['ai.kilo.uts.device_code.denied']);

    const expired = await deviceCode();
    await owner.query(
      `UPDATE uts.device_codes SET created_at = now() - interval '11 minutes',
              expires_at = now() - interval '1 minute' WHERE device_code_hash = $1`,
      [sha256(expired.code)]
    );
    expect((await signIn.exchangeDeviceCode(exchangeInput(expired.code))).outcome).toBe(
      'expired_token'
    );
    expect((await signIn.exchangeDeviceCode(exchangeInput(token()))).outcome).toBe('invalid_grant');
  });

  it('does not consume a first-party device code that expires during redemption', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const { code, userCodeHash, deviceCodeId } = await deviceCode();
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');

    const { rows } = await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    let redeem: Promise<DeviceExchangeResult> | undefined;
    await owner.query('BEGIN');
    try {
      await owner.query('SELECT id FROM uts.device_codes WHERE id = $1 FOR UPDATE', [deviceCodeId]);
      redeem = signIn.exchangeDeviceCode(exchangeInput(code));
      await waitForLockWaiters(owner, rows[0].pid, 1);
      await owner.query(
        'UPDATE uts.device_codes SET expires_at = clock_timestamp() WHERE id = $1',
        [deviceCodeId]
      );
      await owner.query('COMMIT');
    } catch (error) {
      await owner.query('ROLLBACK');
      await redeem?.catch(() => undefined);
      throw error;
    }

    await expect(redeem).resolves.toMatchObject({ outcome: 'expired_token' });
    expect(
      (await owner.query('SELECT status FROM uts.device_codes WHERE id = $1', [deviceCodeId])).rows
    ).toEqual([{ status: 'approved' }]);
  });

  it('B3-32: stores the approving session’s SSO organization on a third-party device family and keeps it through rotation', async () => {
    const accountId = await insertAccount(owner);
    const ssoOrg = randomUUID();
    const ssoOrganization = `org_${randomUUID()}`;
    const ssoConn = authorityFixture.connection(ssoOrg, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: ssoOrganization,
    });
    authorityFixture.domain(ssoOrg, `${ssoOrg.slice(0, 8)}.example.test`);
    const sessionValue = token();
    const session = await owner.query<{ id: string }>(
      `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at,
         expires_at, sso_connection_id, sso_organization_id)
       VALUES ($1, $2, now(), '{sso}', now() + interval '14 days', now() + interval '29 days', $3, $4)
       RETURNING id`,
      [accountId, sha256(sessionValue), ssoConn.workosConnectionId, ssoOrganization]
    );
    const clientId = `https://client.example.com/${randomUUID()}/client.json`;
    await identityStoreThirdParty(
      new IdentityStore(app),
      authorityFixture.orgs,
      authorityFixture.sso
    ).saveClient({
      clientId,
      metadata: {
        client_id: clientId,
        client_name: 'Example MCP client',
        redirect_uris: [],
        grant_types: [UTS_GRANT_TYPES.deviceCode],
      },
      etag: '"v1"',
      cacheSeconds: 600,
      expectedFetchedAt: null,
    });
    const scope = 'kilo-mcp:catalog.read';
    const userCodeHash = randomBytes(32);
    const deviceCodeHash = randomBytes(32);
    expect(
      await signIn.createDeviceCode({
        deviceCodeHash,
        userCodeHash,
        clientId,
        scopes: [scope],
        orgId: null,
        network: { clientIp: null, userAgent: null, asn: null, city: null, country: null },
      })
    ).toMatchObject({ outcome: 'created' });
    const pending = await signIn.readDeviceCode({
      userCodeHash,
      sessionTokenHash: sha256(sessionValue),
      clientIp: null,
      rpId: RP_ID,
    });
    if (pending.outcome !== 'pending_third_party') throw new Error('expected a pending code');
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        sessionTokenHash: sha256(sessionValue),
        source: 'typed',
        clientIp: null,
        approve: true,
        deviceCodeId: pending.deviceCodeId,
        thirdParty: { orgId: null, consent: [scope], scopes: utsScopeEntry },
      })
    ).toBe('approved');
    const stored = await owner.query<{ sso_organization_id: string | null }>(
      'SELECT sso_organization_id FROM uts.third_party_grant_families WHERE id = $1',
      [pending.deviceCodeId]
    );
    expect(stored.rows).toEqual([{ sso_organization_id: ssoOrganization }]);

    // The session's organization moving on afterwards does not move the family.
    await owner.query('UPDATE uts.browser_sessions SET sso_organization_id = $2 WHERE id = $1', [
      session.rows[0].id,
      `org_${randomUUID()}`,
    ]);
    const refreshTokenHash = randomBytes(32);
    expect(
      await signIn.exchangeDeviceCode({
        environment,
        clientId,
        deviceCodeHash,
        refreshTokenHash,
        scopes: null,
        resources: null,
      })
    ).toMatchObject({ outcome: 'issued', ssoOrganizationId: ssoOrganization });
    expect(
      await grants.refreshThirdParty({
        environment,
        tokenHash: refreshTokenHash,
        clientId,
        newTokenHash: randomBytes(32),
        scopes: null,
        resources: null,
      })
    ).toMatchObject({ outcome: 'issued', ssoOrganizationId: ssoOrganization });
  });
});

describe('device grant with an organization', () => {
  it('binds a first-party grant to the organization the session approved', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    const session = await browserSession(accountId);
    const { code, userCodeHash, deviceCodeId } = await deviceCode(
      ['kilo-api:permission-policy.read'],
      orgId
    );
    expect(
      await signIn.readDeviceCode({
        userCodeHash,
        sessionTokenHash: session.hash,
        clientIp: null,
        rpId: RP_ID,
      })
    ).toMatchObject({
      outcome: 'pending',
      organization: { id: orgId, member: true, ssoRequired: false, eligible: true },
    });
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');
    const jkt = randomBytes(32);
    const grantId = randomUUID();
    const exchange = exchangeInput(code, { proof: proofOf(jkt), grantId });
    expect(await signIn.exchangeDeviceCode(exchange)).toMatchObject({
      outcome: 'issued',
      orgId,
      orgRole: 'member',
      scopes: ['kilo-api:permission-policy.read'],
    });
    const stored = await owner.query<{
      org_id: string;
      selected_sso_connection: string | null;
    }>(`SELECT org_id, selected_sso_connection FROM uts.refresh_grants WHERE id = $1`, [grantId]);
    expect(stored.rows).toEqual([{ org_id: orgId, selected_sso_connection: null }]);
    expect(
      await grants.refreshFirstParty({
        environment,
        clientId: 'kilo-cli',
        tokenHash: exchange.refreshTokenHash,
        grantId,
        proof: proofOf(jkt),
        scopes: null,
        resources: null,
      })
    ).toMatchObject({ outcome: 'issued', orgId, orgRole: 'member' });
  });

  it('preserves an optional-SSO organization approval’s WorkOS provenance and refuses a disabled connection', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const connection = authorityFixture.connection(orgId, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `org_${randomUUID()}`,
    });
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
    const session = await browserSession(accountId);
    await owner.query(
      `UPDATE uts.browser_sessions
       SET amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3,
         selected_sso_activation = $4
       WHERE token_hash = $1`,
      [
        session.hash,
        connection.workosConnectionId,
        connection.workosOrganizationId,
        connection.selectedSsoActivation,
      ]
    );
    const { code, userCodeHash, deviceCodeId } = await deviceCode(
      ['kilo-api:permission-policy.read'],
      orgId
    );
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');
    const jkt = randomBytes(32);
    const grantId = randomUUID();
    const exchange = exchangeInput(code, { proof: proofOf(jkt), grantId });
    expect(await signIn.exchangeDeviceCode(exchange)).toMatchObject({
      outcome: 'issued',
      orgId,
      orgRole: 'member',
    });
    const stored = await owner.query<{
      selected_sso_connection: string;
      selected_sso_organization: string;
      selected_sso_activation: string;
    }>(
      `SELECT selected_sso_connection, selected_sso_organization, selected_sso_activation
       FROM uts.refresh_grants WHERE id = $1`,
      [grantId]
    );
    expect(stored.rows).toEqual([
      {
        selected_sso_connection: connection.workosConnectionId,
        selected_sso_organization: connection.workosOrganizationId,
        selected_sso_activation: connection.selectedSsoActivation,
      },
    ]);

    const second = await deviceCode(['kilo-api:permission-policy.read'], orgId);
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash: second.userCodeHash,
        deviceCodeId: second.deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');
    authorityFixture.connectionStatus(connection.workosConnectionId, 'inactive');
    const secondGrantId = randomUUID();
    expect(
      await signIn.exchangeDeviceCode(
        exchangeInput(second.code, { proof: proofOf(randomBytes(32)), grantId: secondGrantId })
      )
    ).toMatchObject({ outcome: 'invalid_grant' });
    const minted = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.refresh_grants WHERE id = $1',
      [secondGrantId]
    );
    expect(minted.rows).toEqual([{ count: 0 }]);
  });

  it('preserves cross-organization WorkOS provenance on an optional-SSO approval and refuses a disabled connection', async () => {
    const accountId = await insertAccount(owner);
    const ssoOrgId = randomUUID();
    const connection = authorityFixture.connection(ssoOrgId, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `org_${randomUUID()}`,
    });
    authorityFixture.domain(ssoOrgId, `${ssoOrgId.slice(0, 8)}.example.test`);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    const session = await browserSession(accountId);
    await owner.query(
      `UPDATE uts.browser_sessions
       SET amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3,
         selected_sso_activation = $4
       WHERE token_hash = $1`,
      [
        session.hash,
        connection.workosConnectionId,
        connection.workosOrganizationId,
        connection.selectedSsoActivation,
      ]
    );
    const { code, userCodeHash, deviceCodeId } = await deviceCode(
      ['kilo-api:permission-policy.read'],
      orgId
    );
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');
    const grantId = randomUUID();
    expect(
      await signIn.exchangeDeviceCode(
        exchangeInput(code, { proof: proofOf(randomBytes(32)), grantId })
      )
    ).toMatchObject({ outcome: 'issued', orgId, orgRole: 'member' });
    const stored = await owner.query<{
      selected_sso_connection: string;
      selected_sso_organization: string;
      selected_sso_activation: string;
    }>(
      `SELECT selected_sso_connection, selected_sso_organization, selected_sso_activation
       FROM uts.refresh_grants WHERE id = $1`,
      [grantId]
    );
    expect(stored.rows).toEqual([
      {
        selected_sso_connection: connection.workosConnectionId,
        selected_sso_organization: connection.workosOrganizationId,
        selected_sso_activation: connection.selectedSsoActivation,
      },
    ]);

    const second = await deviceCode(['kilo-api:permission-policy.read'], orgId);
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash: second.userCodeHash,
        deviceCodeId: second.deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');
    authorityFixture.connectionStatus(connection.workosConnectionId, 'inactive');
    const secondGrantId = randomUUID();
    expect(
      await signIn.exchangeDeviceCode(
        exchangeInput(second.code, { proof: proofOf(randomBytes(32)), grantId: secondGrantId })
      )
    ).toMatchObject({ outcome: 'invalid_grant' });
    const minted = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.refresh_grants WHERE id = $1',
      [secondGrantId]
    );
    expect(minted.rows).toEqual([{ count: 0 }]);
  });

  it('refuses a code whose organization the session does not belong to', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.organization(orgId);
    const session = await browserSession(accountId);
    const { userCodeHash, deviceCodeId } = await deviceCode(
      ['kilo-api:permission-policy.read'],
      orgId
    );
    expect(
      await signIn.readDeviceCode({
        userCodeHash,
        sessionTokenHash: session.hash,
        clientIp: null,
        rpId: RP_ID,
      })
    ).toMatchObject({
      outcome: 'pending',
      organization: { id: orgId, member: false, eligible: false, canStartSso: false },
    });
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('org_denied');
  });

  it('needs the organization SSO proof when the policy requires it', async () => {
    const accountId = await insertAccount(owner);
    await owner.query(
      `UPDATE uts.accounts SET primary_email = 'member@corp.example' WHERE id = $1`,
      [accountId]
    );
    const orgId = randomUUID();
    const connection = authorityFixture.connection(orgId, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `org_${randomUUID()}`,
    });
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.domain(orgId, 'corp.example', 'verified');
    authorityFixture.policy(orgId, 'required');
    const session = await browserSession(accountId);
    const { code, userCodeHash, deviceCodeId } = await deviceCode(
      ['kilo-api:permission-policy.read'],
      orgId
    );
    const read = () =>
      signIn.readDeviceCode({
        userCodeHash,
        sessionTokenHash: session.hash,
        clientIp: null,
        rpId: RP_ID,
      });
    const decide = () =>
      signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      });
    expect(await read()).toMatchObject({
      outcome: 'pending',
      organization: { ssoRequired: true, eligible: false, canStartSso: true },
    });
    expect(await decide()).toBe('org_denied');
    await owner.query(
      `UPDATE uts.browser_sessions
       SET amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3,
         selected_sso_activation = $4
       WHERE token_hash = $1`,
      [
        session.hash,
        connection.workosConnectionId,
        connection.workosOrganizationId,
        connection.selectedSsoActivation,
      ]
    );
    expect(await read()).toMatchObject({
      outcome: 'pending',
      organization: { ssoRequired: true, eligible: true },
    });
    expect(await decide()).toBe('approved');
    const jkt = randomBytes(32);
    const grantId = randomUUID();
    const exchange = exchangeInput(code, { proof: proofOf(jkt), grantId });
    expect(await signIn.exchangeDeviceCode(exchange)).toMatchObject({
      outcome: 'issued',
      orgId,
      orgRole: 'member',
    });
    const stored = await owner.query<{
      selected_sso_connection: string;
      selected_sso_organization: string;
      selected_sso_activation: string;
    }>(
      `SELECT selected_sso_connection, selected_sso_organization, selected_sso_activation
       FROM uts.refresh_grants WHERE id = $1`,
      [grantId]
    );
    expect(stored.rows).toEqual([
      {
        selected_sso_connection: connection.workosConnectionId,
        selected_sso_organization: connection.workosOrganizationId,
        selected_sso_activation: connection.selectedSsoActivation,
      },
    ]);
    // The organization now serves a different connection, so the stored proof no longer names
    // its live authority and the refresh must stop minting.
    authorityFixture.replaceConnection(orgId, `conn_${randomUUID()}`);
    expect(
      await grants.refreshFirstParty({
        environment,
        clientId: 'kilo-cli',
        tokenHash: exchange.refreshTokenHash,
        grantId,
        proof: proofOf(jkt),
        scopes: null,
        resources: null,
      })
    ).toMatchObject({ outcome: 'invalid_grant' });
  });

  it('re-checks the membership at exchange, once the approval stands', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    const session = await browserSession(accountId);
    const { code, userCodeHash, deviceCodeId } = await deviceCode(
      ['kilo-api:permission-policy.read'],
      orgId
    );
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');
    authorityFixture.removeMember(accountId, orgId);
    expect(
      await signIn.exchangeDeviceCode(exchangeInput(code, { proof: proofOf(randomBytes(32)) }))
    ).toMatchObject({ outcome: 'invalid_grant' });
    const minted = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.refresh_grants WHERE account_id = $1',
      [accountId]
    );
    expect(minted.rows).toEqual([{ count: 0 }]);
  });

  it('refuses an organization scope the member role does not admit', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'admin');
    const session = await browserSession(accountId);
    const scopes = ['ai-attribution:attributions.write'];
    const decide = (code: { userCodeHash: Uint8Array; deviceCodeId: string }) =>
      signIn.decideDeviceCode({
        environment,
        userCodeHash: code.userCodeHash,
        deviceCodeId: code.deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      });
    const first = await deviceCode(scopes, orgId);
    expect(
      await signIn.readDeviceCode({
        userCodeHash: first.userCodeHash,
        sessionTokenHash: session.hash,
        clientIp: null,
        rpId: RP_ID,
      })
    ).toMatchObject({
      outcome: 'pending',
      organization: {
        member: true,
        roleDenied: true,
        eligible: false,
        canStartSso: false,
      },
    });
    expect(await decide(first)).toBe('org_denied');

    // A member approves it, and the role drops before redemption: the exchange re-checks.
    authorityFixture.member(accountId, orgId, 'member');
    const second = await deviceCode(scopes, orgId);
    expect(await decide(second)).toBe('approved');
    authorityFixture.member(accountId, orgId, 'admin');
    expect(
      await signIn.exchangeDeviceCode(
        exchangeInput(second.code, { proof: proofOf(randomBytes(32)) })
      )
    ).toMatchObject({ outcome: 'invalid_grant' });
    const minted = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.refresh_grants WHERE account_id = $1',
      [accountId]
    );
    expect(minted.rows).toEqual([{ count: 0 }]);
  });

  it('stores the approving session’s SSO proof on an open organization', async () => {
    const accountId = await insertAccount(owner);
    const orgA = randomUUID();
    const orgB = randomUUID();
    authorityFixture.organization(orgA);
    authorityFixture.member(accountId, orgA, 'member');
    const connectionB = authorityFixture.connection(orgB, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `org_${randomUUID()}`,
    });
    authorityFixture.domain(orgB, `${orgB.slice(0, 8)}.example.test`);
    const session = await browserSession(accountId);
    await owner.query(
      `UPDATE uts.browser_sessions
       SET amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3,
         selected_sso_activation = $4
       WHERE token_hash = $1`,
      [
        session.hash,
        connectionB.workosConnectionId,
        connectionB.workosOrganizationId,
        connectionB.selectedSsoActivation,
      ]
    );
    const { code, userCodeHash, deviceCodeId } = await deviceCode(
      ['kilo-api:permission-policy.read'],
      orgA
    );
    expect(
      await signIn.readDeviceCode({
        userCodeHash,
        sessionTokenHash: session.hash,
        clientIp: null,
        rpId: RP_ID,
      })
    ).toMatchObject({ outcome: 'pending', organization: { eligible: true } });
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');
    const stored = await owner.query<{
      selected_sso_connection: string;
      selected_sso_organization: string;
      selected_sso_activation: string;
    }>(
      `SELECT selected_sso_connection, selected_sso_organization, selected_sso_activation
       FROM uts.device_codes WHERE device_code_hash = $1`,
      [sha256(code)]
    );
    expect(stored.rows).toEqual([
      {
        selected_sso_connection: connectionB.workosConnectionId,
        selected_sso_organization: connectionB.workosOrganizationId,
        selected_sso_activation: connectionB.selectedSsoActivation,
      },
    ]);
    const grantId = randomUUID();
    expect(
      await signIn.exchangeDeviceCode(
        exchangeInput(code, { proof: proofOf(randomBytes(32)), grantId })
      )
    ).toMatchObject({ outcome: 'issued', orgId: orgA });
    const grant = await owner.query<{ selected_sso_connection: string | null }>(
      'SELECT selected_sso_connection FROM uts.refresh_grants WHERE id = $1',
      [grantId]
    );
    expect(grant.rows).toEqual([{ selected_sso_connection: connectionB.workosConnectionId }]);
  });

  it('accepts any live connection for a non-CLI organization scope', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const connection = authorityFixture.connection(orgId, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `org_${randomUUID()}`,
    });
    authorityFixture.member(accountId, orgId, 'member');
    // A required policy with no verified domain: the CLI-only single-connection predicate would
    // refuse this organization, and this scope is not the CLI permission policy.
    authorityFixture.policy(orgId, 'required');
    const session = await browserSession(accountId);
    await owner.query(
      `UPDATE uts.browser_sessions
       SET amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3,
         selected_sso_activation = $4
       WHERE token_hash = $1`,
      [
        session.hash,
        connection.workosConnectionId,
        connection.workosOrganizationId,
        connection.selectedSsoActivation,
      ]
    );
    const { code, userCodeHash, deviceCodeId } = await deviceCode(
      ['ai-attribution:attributions.write'],
      orgId
    );
    expect(
      await signIn.readDeviceCode({
        userCodeHash,
        sessionTokenHash: session.hash,
        clientIp: null,
        rpId: RP_ID,
      })
    ).toMatchObject({
      outcome: 'pending',
      organization: { ssoRequired: true, eligible: true, canStartSso: false },
    });
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('approved');
    expect(
      await signIn.exchangeDeviceCode(exchangeInput(code, { proof: proofOf(randomBytes(32)) }))
    ).toMatchObject({ outcome: 'issued', orgId, orgRole: 'member' });
  });

  it('refuses a CLI permission-policy organization whose required SSO authority has no verified domain', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const connection = authorityFixture.connection(orgId, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `org_${randomUUID()}`,
    });
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.policy(orgId, 'required');
    const session = await browserSession(accountId);
    await owner.query(
      `UPDATE uts.browser_sessions
       SET amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3,
         selected_sso_activation = $4
       WHERE token_hash = $1`,
      [
        session.hash,
        connection.workosConnectionId,
        connection.workosOrganizationId,
        connection.selectedSsoActivation,
      ]
    );
    const { userCodeHash, deviceCodeId } = await deviceCode(
      ['kilo-api:permission-policy.read'],
      orgId
    );
    expect(
      await signIn.readDeviceCode({
        userCodeHash,
        sessionTokenHash: session.hash,
        clientIp: null,
        rpId: RP_ID,
      })
    ).toMatchObject({
      outcome: 'pending',
      organization: {
        member: true,
        roleDenied: false,
        ssoRequired: true,
        eligible: false,
        canStartSso: false,
      },
    });
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        deviceCodeId,
        sessionTokenHash: session.hash,
        clientIp: network.clientIp,
        source: 'typed',
        approve: true,
      })
    ).toBe('org_denied');
  });
});

describe('device organization eligibility', () => {
  const ORG_ID = '3d594650-3436-4d3f-9c1d-0f7b6f9a1f2e';
  const requiredAuthority = (
    role: 'admin' | 'member',
    verifiedDomains: readonly string[] = ['corp.example']
  ): OrgAuthorityAnswer => ({
    kind: 'member',
    organization: { id: ORG_ID, name: 'Acme', role, ssoEnforcement: 'required' },
    sso: {
      kind: 'ok',
      appOrganizationId: 'app_org',
      orgName: 'Acme',
      workosOrganizationId: 'workos_org',
      workosConnectionIds: ['conn_1'],
      workosConnectionId: 'conn_1',
      verifiedDomains,
      enforcement: 'required',
    },
  });
  const matchingSession = { ssoConnectionId: 'conn_1', ssoOrganizationId: 'workos_org' };
  const noSessionProof = { ssoConnectionId: null, ssoOrganizationId: null };
  const eligibility = (
    role: 'admin' | 'member',
    scopes: readonly string[],
    session: { ssoConnectionId: string | null; ssoOrganizationId: string | null },
    verifiedDomains?: readonly string[]
  ) =>
    organizationEligibility(
      { clientId: 'kilo-cli', orgId: ORG_ID, scopes },
      requiredAuthority(role, verifiedDomains),
      session
    );

  it('requires an admitted role and a satisfied required SSO for eligibility', () => {
    const roleDenied = eligibility('admin', ['ai-attribution:attributions.write'], matchingSession);
    expect(roleDenied).toMatchObject({
      member: true,
      roleAllowed: false,
      ssoSatisfied: true,
      eligible: false,
      canStartSso: false,
    });
    const ssoRequired = eligibility('member', ['kilo-api:permission-policy.read'], noSessionProof);
    expect(ssoRequired).toMatchObject({
      roleAllowed: true,
      ssoSatisfied: false,
      eligible: false,
      canStartSso: true,
    });
    const satisfied = eligibility('member', ['kilo-api:permission-policy.read'], matchingSession);
    expect(satisfied).toMatchObject({ ssoSatisfied: true, eligible: true, canStartSso: false });
  });

  it('refuses a CLI permission-policy authority without one verified domain', () => {
    const noVerifiedDomain = eligibility(
      'member',
      ['kilo-api:permission-policy.read'],
      matchingSession,
      []
    );
    expect(noVerifiedDomain).toMatchObject({
      roleAllowed: true,
      ssoSatisfied: true,
      eligible: false,
      canStartSso: false,
    });
  });
});

/**
 * A first-party grant made through a code exchange (migration 0004), and how to present it; bound
 * to `orgId` when given, whose membership the caller inserted.
 */
async function firstPartyGrant(
  accountId: string,
  scopes = ['gateway:models.read', 'kilo-chat:messages.read'],
  orgId: string | null = null,
  browser?: { browserSessionId: string; authTime: Date }
) {
  const code = token();
  const verifier = token();
  const challengeValue = sha256(verifier).toString('base64url');
  const jkt = randomBytes(32);
  expect(
    await grants.issueCode({
      environment,
      codeHash: sha256(code),
      client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: jkt },
      accountId,
      browserSessionId: browser?.browserSessionId ?? null,
      redirectUri: 'http://127.0.0.1:4100/callback',
      audiences: [...new Set(scopes.map(scope => scope.split(':')[0]))],
      scopes,
      orgId,
      codeChallenge: challengeValue,
      authTime: browser?.authTime ?? new Date(),
      amr: browser === undefined ? ['passkey'] : ['oauth'],
    })
  ).toEqual({ outcome: 'issued', orgRole: orgId === null ? null : expect.any(String) });
  const refreshToken = `kilo_rt_${token()}`;
  const grantId = randomUUID();
  const exchanged = await grants.exchangeCode({
    environment,
    codeHash: sha256(code),
    clientId: 'kilo-cli',
    redirectUri: 'http://127.0.0.1:4100/callback',
    codeChallenge: challengeValue,
    binding: {
      kind: 'first_party',
      proof: proofOf(jkt),
      clientClass: 'desktop',
      device,
    },
    grantId,
    refreshTokenHash: sha256(refreshToken),
    scopes: null,
    resources: null,
  });
  expect(exchanged.outcome).toBe('issued');
  return { refreshToken, grantId, jkt };
}

/**
 * A live `kilo-mobile` grant of `accountId`, as an attested code exchange stores it, inserted as
 * the owner; `scopes` must be in canonical order.
 */
async function mobileGrant(accountId: string, scopes: string[], orgId: string | null = null) {
  const sessionId = await insertDeviceSession(owner, accountId, 'mobile');
  const refreshToken = `kilo_rt_${token()}`;
  const grantId = randomUUID();
  const jkt = randomBytes(32);
  await owner.query(
    `INSERT INTO uts.refresh_grants (
       id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
       allowed_scopes, org_id, idle_expires_at, expires_at
     ) VALUES ($1, $2, $3, 'kilo-mobile', 'mobile', $4, $5, $6, $7, now() + interval '60 days',
       now() + interval '365 days')`,
    [grantId, accountId, sessionId, sha256(refreshToken), jkt, scopes, orgId]
  );
  return { refreshToken, grantId, jkt };
}

describe('one-time tickets', () => {
  it('mint from a grant with its DPoP key, once per proof, for an audience of its scopes', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const ticket = token();
    const issue = (overrides: Partial<Parameters<TicketStore['issue']>[0]> = {}) =>
      tickets.issue({
        environment,
        tokenHash: sha256(grant.refreshToken),
        grantId: grant.grantId,
        clientId: 'kilo-cli',
        proof: proofOf(grant.jkt),
        ticketHash: sha256(token()),
        purpose: 'stream',
        audience: 'kilo-chat',
        resource: 'session-1',
        ...overrides,
      });
    const issued = await issue({ ticketHash: sha256(ticket) });
    expect(issued.outcome).toBe('issued');
    if (issued.outcome !== 'issued') throw new Error('expected a ticket');
    expect(Math.round((issued.expiresAt.getTime() - Date.now()) / 1000)).toBeLessThanOrEqual(60);

    const replayed = proofOf(grant.jkt);
    expect((await issue({ proof: replayed })).outcome).toBe('issued');
    expect(await issue({ proof: replayed })).toEqual({ outcome: 'dpop_replay' });
    expect(await issue({ proof: proofOf(randomBytes(32)) })).toEqual({
      outcome: 'dpop_mismatch',
    });
    expect(await issue({ audience: 'session-ingest' })).toEqual({ outcome: 'invalid_target' });
    expect(await issue({ clientId: 'kilo-mobile' })).toEqual({ outcome: 'invalid_grant' });
    expect(await issue({ tokenHash: sha256(token()) })).toEqual({ outcome: 'invalid_grant' });

    const types = await auditTypes(accountId);
    expect(types.filter(type => type === 'ai.kilo.uts.ticket.issued')).toHaveLength(2);
    expect(types.filter(type => type === 'ai.kilo.uts.ticket.denied')).toHaveLength(1);
    expect(await eventsText(accountId)).not.toContain(ticket);
  });

  it('redeem once for their audience; a second use and a wrong audience answer unknown', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const ticket = token();
    const issued = await tickets.issue({
      environment,
      tokenHash: sha256(grant.refreshToken),
      grantId: grant.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(grant.jkt),
      ticketHash: sha256(ticket),
      purpose: 'terminal',
      audience: 'gateway',
      resource: null,
    });
    expect(issued.outcome).toBe('issued');

    const redeem = (hash: Buffer, audience: string) =>
      tickets.redeem(environment, hash, audience, 'terminal', null);
    expect(await redeem(sha256(ticket), 'kilo-chat')).toEqual({ outcome: 'unknown' });
    expect(await redeem(sha256(ticket), 'kilo-chat')).toEqual({ outcome: 'unknown' });
    const grantExpiry = Math.floor(Date.now() / 1000) + 120;
    await owner.query(
      `UPDATE uts.refresh_grants
       SET expires_at = to_timestamp($2::double precision + 60),
           idle_expires_at = to_timestamp($2::double precision)
       WHERE id = $1`,
      [grant.grantId, grantExpiry]
    );
    expect(await redeem(sha256(ticket), 'gateway')).toEqual({
      outcome: 'redeemed',
      accountId,
      purpose: 'terminal',
      resource: null,
      orgId: null,
      grantId: grant.grantId,
      clientId: 'kilo-cli',
      sourceExpiresAt: grantExpiry,
    });
    expect(await redeem(sha256(ticket), 'gateway')).toEqual({ outcome: 'unknown' });
    expect(await redeem(sha256(ticket), 'gateway')).toEqual({ outcome: 'unknown' });
    expect(await redeem(sha256(token()), 'gateway')).toEqual({ outcome: 'unknown' });
    const types = (await auditTypes(accountId)).filter(type =>
      type.startsWith('ai.kilo.uts.ticket.')
    );
    expect(types).toEqual([
      'ai.kilo.uts.ticket.issued',
      'ai.kilo.uts.ticket.denied',
      'ai.kilo.uts.ticket.redeemed',
      'ai.kilo.uts.ticket.reused',
    ]);
  });

  it('redeem only for the purpose and resource they were minted for, and stay usable after a mismatch', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const ticket = token();
    const issued = await tickets.issue({
      environment,
      tokenHash: sha256(grant.refreshToken),
      grantId: grant.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(grant.jkt),
      ticketHash: sha256(ticket),
      purpose: 'terminal',
      audience: 'gateway',
      resource: 'box-1',
    });
    expect(issued.outcome).toBe('issued');
    for (const [purpose, resource] of [
      ['stream', 'box-1'],
      ['terminal', 'box-2'],
      ['terminal', null],
    ] as const) {
      expect(
        await tickets.redeem(environment, sha256(ticket), 'gateway', purpose, resource)
      ).toEqual({ outcome: 'unknown' });
    }
    expect(
      await tickets.redeem(environment, sha256(ticket), 'gateway', 'terminal', 'box-1')
    ).toMatchObject({ outcome: 'redeemed', purpose: 'terminal', resource: 'box-1' });
    // One denied row a minute for the three mismatches, as for a wrong audience.
    const types = (await auditTypes(accountId)).filter(type =>
      type.startsWith('ai.kilo.uts.ticket.')
    );
    expect(types).toEqual([
      'ai.kilo.uts.ticket.issued',
      'ai.kilo.uts.ticket.denied',
      'ai.kilo.uts.ticket.redeemed',
    ]);
  });

  it('redeem nothing once the ticket expired or its grant ended', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const mint = async () => {
      const ticket = token();
      const issued = await tickets.issue({
        environment,
        tokenHash: sha256(grant.refreshToken),
        grantId: grant.grantId,
        clientId: 'kilo-cli',
        proof: proofOf(grant.jkt),
        ticketHash: sha256(ticket),
        purpose: 'download',
        audience: 'gateway',
        resource: 'export-1',
      });
      expect(issued.outcome).toBe('issued');
      return ticket;
    };
    const expired = await mint();
    await owner.query(
      `UPDATE uts.tickets SET created_at = now() - interval '2 minutes',
              expires_at = now() - interval '1 minute' WHERE ticket_hash = $1`,
      [sha256(expired)]
    );
    expect(
      (await tickets.redeem(environment, sha256(expired), 'gateway', 'download', 'export-1'))
        .outcome
    ).toBe('unknown');

    const live = await mint();
    await owner.query(
      `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
       WHERE id = $1`,
      [grant.grantId]
    );
    expect(
      (await tickets.redeem(environment, sha256(live), 'gateway', 'download', 'export-1')).outcome
    ).toBe('unknown');
  });

  it('redeem an organization ticket only while the membership and SSO requirement still hold', async () => {
    const mint = async (grant: { refreshToken: string; grantId: string; jkt: Buffer }) => {
      const ticket = token();
      const issued = await tickets.issue({
        environment,
        tokenHash: sha256(grant.refreshToken),
        grantId: grant.grantId,
        clientId: 'kilo-cli',
        proof: proofOf(grant.jkt),
        ticketHash: sha256(ticket),
        purpose: 'stream',
        audience: 'gateway',
        resource: null,
      });
      expect(issued.outcome).toBe('issued');
      return ticket;
    };
    const memberGrant = async () => {
      const accountId = await insertAccount(owner);
      const orgId = randomUUID();
      authorityFixture.member(accountId, orgId, 'member');
      return { orgId, grant: await firstPartyGrant(accountId, ['gateway:models.read'], orgId) };
    };

    const removed = await memberGrant();
    const before = await mint(removed.grant);
    expect(
      await tickets.redeem(environment, sha256(before), 'gateway', 'stream', null)
    ).toMatchObject({
      outcome: 'redeemed',
      orgId: removed.orgId,
    });
    const afterRemoval = await mint(removed.grant);
    authorityFixture.removeOrganizationMembers(removed.orgId);
    expect(
      await tickets.redeem(environment, sha256(afterRemoval), 'gateway', 'stream', null)
    ).toEqual({
      outcome: 'unknown',
    });

    // The grant signed in with a passkey; an SSO requirement set after the mint refuses it.
    const ssoRequired = await memberGrant();
    const afterPolicy = await mint(ssoRequired.grant);
    authorityFixture.policy(ssoRequired.orgId, 'required');
    expect(
      await tickets.redeem(environment, sha256(afterPolicy), 'gateway', 'stream', null)
    ).toEqual({
      outcome: 'unknown',
    });
  });

  it('mint a mapped audience ticket only from a grant holding its scope, under the organization rule', async () => {
    const STREAM_SCOPE = 'kilo-api:cloud-agent.sessions.read';
    const accountId = await insertAccount(owner);
    const grant = await mobileGrant(accountId, ['gateway:models.read', STREAM_SCOPE]);
    const issue = (
      overrides: Partial<Parameters<TicketStore['issueForScope']>[0]> = {},
      from = grant
    ) =>
      tickets.issueForScope({
        environment,
        tokenHash: sha256(from.refreshToken),
        grantId: from.grantId,
        clientId: 'kilo-mobile',
        proof: proofOf(from.jkt),
        ticketHash: sha256(token()),
        purpose: 'stream',
        audience: 'cloud-agent-stream',
        resource: 'stream:session-1',
        scope: STREAM_SCOPE,
        orgId: null,
        ...overrides,
      });
    const redeem = (ticket: string) =>
      tickets.redeem(
        environment,
        sha256(ticket),
        'cloud-agent-stream',
        'stream',
        'stream:session-1'
      );

    const ticket = token();
    expect((await issue({ ticketHash: sha256(ticket) })).outcome).toBe('issued');
    expect(
      await tickets.redeem(
        environment,
        sha256(ticket),
        'cloud-agent-stream',
        'stream',
        'stream:session-2'
      )
    ).toEqual({ outcome: 'unknown' });
    expect(await redeem(ticket)).toMatchObject({
      outcome: 'redeemed',
      accountId,
      orgId: null,
      grantId: grant.grantId,
    });
    expect(await redeem(ticket)).toEqual({ outcome: 'unknown' });

    // A grant without the scope, another grant id and another key mint nothing.
    const plain = await mobileGrant(accountId, ['gateway:models.read', 'kilo-chat:messages.read']);
    expect(await issue({}, plain)).toEqual({ outcome: 'invalid_target' });
    expect(await issue({ grantId: randomUUID() })).toEqual({ outcome: 'invalid_grant' });
    expect(await issue({ proof: proofOf(randomBytes(32)) })).toEqual({
      outcome: 'dpop_mismatch',
    });

    // The statement admits only the mobile stream tuple, whatever the app login passes: another
    // client (even one whose grant holds the scope), audience, purpose or scope mints nothing.
    const cli = await firstPartyGrant(accountId, ['gateway:models.read', STREAM_SCOPE]);
    const countTickets = () =>
      owner
        .query<{ count: number }>(
          'SELECT count(*)::int AS count FROM uts.tickets WHERE account_id = $1',
          [accountId]
        )
        .then(result => result.rows[0].count);
    const auditsBeforeInvalid = await auditTypes(accountId);
    const ticketsBeforeInvalid = await countTickets();
    for (const [overrides, from] of [
      [{ clientId: 'kilo-cli' }, cli],
      [{ audience: 'cloud-agent-terminal', purpose: 'terminal' }, grant],
      [{ audience: 'cloud-agent-preview', purpose: 'preview' }, grant],
      [{ purpose: 'terminal' }, grant],
      [{ scope: 'gateway:models.read' }, grant],
    ] as const) {
      expect(await issue(overrides, from)).toEqual({ outcome: 'invalid_target' });
    }
    expect(await auditTypes(accountId)).toEqual(auditsBeforeInvalid);
    expect(await countTickets()).toBe(ticketsBeforeInvalid);
    // An organization ticket needs an active membership, at mint and at redemption.
    const orgId = randomUUID();
    expect(await issue({ orgId })).toEqual({ outcome: 'org_denied' });
    authorityFixture.member(accountId, orgId, 'member');
    const orgTicket = token();
    expect((await issue({ orgId, ticketHash: sha256(orgTicket) })).outcome).toBe('issued');
    authorityFixture.removeOrganizationMembers(orgId);
    expect(await redeem(orgTicket)).toEqual({ outcome: 'unknown' });
    expect(await issue({ orgId })).toEqual({ outcome: 'org_denied' });

    // A grant bound to one organization mints for that organization only.
    const boundOrg = randomUUID();
    authorityFixture.member(accountId, boundOrg, 'member');
    const bound = await mobileGrant(accountId, [STREAM_SCOPE], boundOrg);
    expect(await issue({ orgId }, bound)).toEqual({ outcome: 'org_denied' });
    const boundTicket = token();
    expect((await issue({ ticketHash: sha256(boundTicket) }, bound)).outcome).toBe('issued');
    expect(await redeem(boundTicket)).toMatchObject({ outcome: 'redeemed', orgId: boundOrg });

    // The ticket never outlives the grant's idle deadline.
    await owner.query(
      `UPDATE uts.refresh_grants SET idle_expires_at = now() + interval '5 seconds' WHERE id = $1`,
      [grant.grantId]
    );
    const short = await issue();
    if (short.outcome !== 'issued') throw new Error('expected a ticket');
    expect(short.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(5_000);
  });

  it('mint a mobile terminal ticket only from a grant holding the session write scope', async () => {
    const WRITE_SCOPE = 'kilo-api:cloud-agent.sessions.write';
    const accountId = await insertAccount(owner);
    const writer = await mobileGrant(accountId, ['gateway:models.read', WRITE_SCOPE]);
    const reader = await mobileGrant(accountId, [
      'gateway:models.read',
      'kilo-api:cloud-agent.sessions.read',
    ]);
    const resource = 'terminal:session-1:pty_1';
    const issue = (
      from: { refreshToken: string; grantId: string; jkt: Buffer },
      ticketHash: Buffer,
      overrides: Partial<Parameters<TicketStore['issueForScope']>[0]> = {}
    ) =>
      tickets.issueForScope({
        environment,
        tokenHash: sha256(from.refreshToken),
        grantId: from.grantId,
        clientId: 'kilo-mobile',
        proof: proofOf(from.jkt),
        ticketHash,
        purpose: 'terminal',
        audience: 'cloud-agent-terminal',
        resource,
        scope: WRITE_SCOPE,
        orgId: null,
        ...overrides,
      });

    const ticket = token();
    expect((await issue(writer, sha256(ticket))).outcome).toBe('issued');
    expect(
      await tickets.redeem(
        environment,
        sha256(ticket),
        'cloud-agent-terminal',
        'terminal',
        'terminal:session-1:pty_2'
      )
    ).toEqual({ outcome: 'unknown' });
    expect(
      await tickets.redeem(
        environment,
        sha256(ticket),
        'cloud-agent-terminal',
        'terminal',
        resource
      )
    ).toMatchObject({ outcome: 'redeemed', accountId, orgId: null, grantId: writer.grantId });

    // A grant without the write scope, or a request naming the read scope, mints nothing.
    expect(await issue(reader, sha256(token()))).toEqual({ outcome: 'invalid_target' });
    expect(
      await issue(reader, sha256(token()), { scope: 'kilo-api:cloud-agent.sessions.read' })
    ).toEqual({ outcome: 'invalid_target' });
  });
});

describe('sign-in row maintenance', () => {
  function clean(app: pg.Client) {
    return maintainRows(new IdentityStore(app), 'sign_in_rows');
  }

  it('deletes challenges, device codes, tickets and step-ups an hour past their lifetime', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const old = await challenge('sign_in');
    const kept = await challenge('sign_in');
    await owner.query(
      `UPDATE uts.webauthn_challenges SET created_at = now() - interval '2 hours',
              expires_at = now() - interval '2 hours' + interval '5 minutes' WHERE challenge_hash = $1`,
      [old.hash]
    );
    const oldCode = await deviceCode();
    await owner.query(
      `UPDATE uts.device_codes SET created_at = now() - interval '2 hours',
              expires_at = now() - interval '2 hours' + interval '10 minutes' WHERE device_code_hash = $1`,
      [sha256(oldCode.code)]
    );
    const passkey = await storedPasskey(accountId);
    await owner.query(
      `INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id, completed_at, expires_at)
       VALUES ($1, $2, 'gate', $3, now() - interval '2 hours', now() - interval '2 hours' + interval '10 minutes')`,
      [accountId, session.id, passkey.id]
    );
    const freshTicket = randomBytes(32);
    const staleTicket = randomBytes(32);
    for (const [hash, date] of [
      [freshTicket, '0 seconds'],
      [staleTicket, '2 hours'],
    ] satisfies [Buffer, string][]) {
      await owner.query(
        `INSERT INTO uts.tickets (ticket_hash, purpose, audience, account_id, created_at, expires_at, client_id, web_session_id)
        VALUES ($1, 'preview', 'cloud-agent-preview', $2, now() - $3::interval, now() - $3::interval + interval '1 minute', 'kilo-web', $4)`,
        [hash, accountId, date, session.id]
      );
    }
    const app = await db.connect('uts_app_b');
    expect(
      await sqlStateOf(() =>
        app.query('DELETE FROM uts.tickets WHERE ticket_hash = $1', [freshTicket])
      )
    ).toBe('23514');
    const counts = await clean(app);
    expect(Object.fromEntries(counts.map(row => [row.kind, row.deleted]))).toMatchObject({
      tickets: 1,
      webauthn_challenges: 1,
      device_codes: 1,
      step_ups: 1,
    });
    const left = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.webauthn_challenges WHERE challenge_hash = ANY ($1)',
      [[old.hash, kept.hash]]
    );
    expect(left.rows[0].count).toBe(1);
    expect(
      (await owner.query('SELECT 1 FROM uts.tickets WHERE ticket_hash = $1', [freshTicket]))
        .rowCount
    ).toBe(1);
    expect(
      (await owner.query('SELECT 1 FROM uts.tickets WHERE ticket_hash = $1', [staleTicket]))
        .rowCount
    ).toBe(0);
  });

  it('deletes a browser session a day after it ended unless a credential still refers to one of its passes', async () => {
    const accountId = await insertAccount(owner);
    const live = await browserSession(accountId);
    const ended = await browserSession(accountId);
    const endedWithPasskey = await browserSession(accountId);
    const endedWithOidcPolicy = await browserSession(accountId);
    const endedDeviceApproval = await browserSession(accountId);
    const revoked = await browserSession(accountId);
    // An idle end two days ago; the CHECK needs the idle end within 14 days of the last sight.
    for (const session of [ended, endedWithPasskey, endedWithOidcPolicy, endedDeviceApproval]) {
      await owner.query(
        `UPDATE uts.browser_sessions SET created_at = now() - interval '20 days',
                last_seen_at = now() - interval '16 days', idle_expires_at = now() - interval '2 days',
                expires_at = now() + interval '10 days' WHERE id = $1`,
        [session.id]
      );
    }
    const passkey = await storedPasskey(accountId, 0, endedWithPasskey.id);
    const policyPass = await insertGatePass(
      owner,
      accountId,
      'oidc_policy_create',
      endedWithOidcPolicy.id
    );
    await owner.query(
      `INSERT INTO uts.oidc_trust_policies
         (org_id, bot_user_id, name, issuer, subject_pattern, created_by, gate_pass_id)
       VALUES ($1, $2, 'ci', 'https://idp.example.com', 'repo:acme/app', $3, $4)`,
      [randomUUID(), `bot-sa-${randomUUID()}`, accountId, policyPass]
    );
    // A device approval's pass, whose device code maintenance already deleted.
    const approvalPass = await insertGatePass(
      owner,
      accountId,
      'device_approve',
      endedDeviceApproval.id
    );
    await owner.query(
      `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now() - interval '25 hours',
              revoke_reason = 'sign_out' WHERE id = $1`,
      [revoked.id]
    );
    const app = await db.connect('uts_app_a');
    expect(
      await sqlStateOf(() =>
        app.query(
          `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now() - interval '25 hours',
            revoke_reason = 'sign_out' WHERE id = $1`,
          [ended.id]
        )
      )
    ).toBe('23514');
    expect(
      await sqlStateOf(() => app.query('DELETE FROM uts.browser_sessions WHERE id = $1', [live.id]))
    ).toBe('23514');
    expect(
      await sqlStateOf(() =>
        app.query('DELETE FROM uts.browser_sessions WHERE id = $1', [endedWithPasskey.id])
      )
    ).toBe('23514');
    expect(
      await sqlStateOf(() =>
        app.query('DELETE FROM uts.browser_sessions WHERE id = $1', [endedWithOidcPolicy.id])
      )
    ).toBe('23514');
    await clean(app);
    const left = await owner.query<{ id: string }>(
      'SELECT id FROM uts.browser_sessions WHERE account_id = $1',
      [accountId]
    );
    expect(left.rows.map(row => row.id).sort()).toEqual(
      [live.id, endedWithPasskey.id, endedWithOidcPolicy.id].sort()
    );
    const passes = await owner.query('SELECT 1 FROM uts.gate_passes WHERE id = $1', [approvalPass]);
    expect(passes.rows).toEqual([]);

    // The kept session is stamped and left alone for a day; once its passkey is gone, the next
    // look after that day deletes it.
    const stamp = async () =>
      (
        await owner.query<{ kept: Date | null }>(
          'SELECT cleanup_kept_at AS kept FROM uts.browser_sessions WHERE id = $1',
          [endedWithPasskey.id]
        )
      ).rows[0]?.kept;
    const first = await stamp();
    expect(first).toBeInstanceOf(Date);
    const oidcStamp = await owner.query<{ kept: Date | null }>(
      'SELECT cleanup_kept_at AS kept FROM uts.browser_sessions WHERE id = $1',
      [endedWithOidcPolicy.id]
    );
    expect(oidcStamp.rows[0]?.kept).toBeInstanceOf(Date);
    await owner.query('DELETE FROM uts.passkey_credentials WHERE id = $1', [passkey.id]);
    await clean(app);
    expect(await stamp()).toEqual(first);
    await owner.query(
      `UPDATE uts.browser_sessions SET cleanup_kept_at = now() - interval '25 hours' WHERE id = $1`,
      [endedWithPasskey.id]
    );
    await clean(app);
    expect(await stamp()).toBeUndefined();
  });

  it('probes every table whose foreign key refers to a gate pass', async () => {
    // The session cleanup skips a session only for these; a new referring table must join them.
    const referring = await owner.query<{ table: string }>(
      `SELECT conrelid::regclass::text AS table FROM pg_constraint
       WHERE contype = 'f' AND confrelid = 'uts.gate_passes'::regclass ORDER BY 1`
    );
    expect(referring.rows.map(row => row.table)).toEqual([
      'uts.ci_trust_policies',
      'uts.device_codes',
      'uts.oidc_trust_policies',
      'uts.org_bot_keys',
      'uts.passkey_credentials',
      'uts.personal_access_tokens',
      'uts.sign_in_flows',
      'uts.sign_in_methods',
      'uts.third_party_consents',
    ]);
  });

  it('deletes wrong user-code counts whose hour has passed, and keeps a running one', async () => {
    const running = await insertAccount(owner);
    const passed = await insertAccount(owner);
    const host = ownNetwork();
    for (const accountId of [running, passed]) {
      await enterWrongCodes((await browserSession(accountId)).hash, host(1), 1);
    }
    await owner.query(
      `UPDATE uts.account_user_code_failures SET window_started_at = now() - interval '61 minutes'
       WHERE account_id = $1`,
      [passed]
    );
    await owner.query(
      `UPDATE uts.network_user_code_failures SET window_started_at = now() - interval '61 minutes'
       WHERE client_network = $1::inet`,
      [`${host(0)}/24`]
    );
    const app = await db.connect('uts_app_a');
    await clean(app);
    const accounts = await owner.query<{ account_id: string }>(
      'SELECT account_id FROM uts.account_user_code_failures WHERE account_id = ANY($1)',
      [[running, passed]]
    );
    expect(accounts.rows).toEqual([{ account_id: running }]);
    const networks = await owner.query(
      'SELECT 1 FROM uts.network_user_code_failures WHERE client_network = $1::inet',
      [`${host(0)}/24`]
    );
    expect(networks.rows).toEqual([]);
  });
});

describe('anonymous write limits', () => {
  const create = (clientIp: string) =>
    signIn.createDeviceCode({
      deviceCodeHash: sha256(token()),
      userCodeHash: randomBytes(32),
      clientId: 'kilo-cli',
      scopes: ['gateway:models.read'],
      orgId: null,
      network: { ...network, clientIp },
    });

  it('holds at most 5 pending device codes per IPv4 address, so one host cannot block its /24', async () => {
    const [first, second] = randomBytes(2);
    const host = `172.${16 + (first % 16)}.${second}`;
    for (let code = 0; code < 5; code++) {
      expect((await create(`${host}.1`)).outcome).toBe('created');
    }
    expect(await create(`${host}.1`)).toEqual({ outcome: 'too_many_pending' });
    expect((await create(`${host}.2`)).outcome).toBe('created');
    const writers = await owner.query<{ v4: string; v6: string; none: string | null }>(
      `SELECT uts.anonymous_writer('192.0.2.77')::text AS v4,
              uts.anonymous_writer('2001:db8:1:2::5')::text AS v6,
              uts.anonymous_writer(NULL)::text AS none`
    );
    expect(writers.rows).toEqual([{ v4: '192.0.2.77/32', v6: '2001:db8:1::/48', none: null }]);
  });

  it('admits exactly the fifth pending code under concurrent starts from one address', async () => {
    const [first, second] = randomBytes(2);
    const clientIp = `172.${16 + (first % 16)}.${second}.9`;
    for (let code = 0; code < 4; code++) {
      expect((await create(clientIp)).outcome).toBe('created');
    }
    // Each concurrent start gets its own app connection, or the single client would serialize them.
    const connections: pg.Client[] = [];
    const starts = await Promise.all(
      Array.from({ length: 3 }, async () => {
        const connection = await db.connect('uts_app_a');
        connections.push(connection);
        const store = identityStoreSignIn(new IdentityStore(connection), authorityFixture.sso, {
          freshOrgs: authorityFixture.orgs,
        });
        return await store.createDeviceCode({
          deviceCodeHash: sha256(token()),
          userCodeHash: randomBytes(32),
          clientId: 'kilo-cli',
          scopes: ['gateway:models.read'],
          orgId: null,
          network: { ...network, clientIp },
        });
      })
    );
    expect(starts.map(start => start.outcome).sort()).toEqual([
      'created',
      'too_many_pending',
      'too_many_pending',
    ]);
    const stored = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM uts.device_codes
       WHERE anonymous_writer = uts.anonymous_writer($1::inet) AND status = 'pending'`,
      [clientIp]
    );
    expect(stored.rows).toEqual([{ count: 5 }]);
    await Promise.all(connections.map(connection => connection.end()));
  });

  it('holds at most 5 pending device codes for starts without a connecting address', async () => {
    // A start that names no network shares the unknown bucket; it never skips the cap.
    await owner.query(
      `UPDATE uts.device_codes SET expires_at = now() - interval '1 minute'
       WHERE client_ip IS NULL AND status = 'pending'`
    );
    const createAnonymous = () =>
      signIn.createDeviceCode({
        deviceCodeHash: sha256(token()),
        userCodeHash: randomBytes(32),
        clientId: 'kilo-cli',
        scopes: ['gateway:models.read'],
        orgId: null,
        network: { ...network, clientIp: null },
      });
    for (let code = 0; code < 5; code++) {
      expect((await createAnonymous()).outcome).toBe('created');
    }
    expect(await createAnonymous()).toEqual({ outcome: 'too_many_pending' });
  });

  it('counts email starts without a connecting address against the unknown-network bucket', async () => {
    await owner.query(
      `DELETE FROM uts.network_email_sign_in_starts WHERE client_network = '0.0.0.0/32'::inet`
    );
    for (let start = 0; start < 30; start++) {
      expect(await signIn.countEmailNetworkStart(null)).toEqual({ allowed: true });
    }
    expect(await signIn.countEmailNetworkStart(null)).toMatchObject({ allowed: false });
  });

  it('holds at most 5 pending device codes per IPv6 /48, whatever /64 each came from', async () => {
    const site = `2001:db8:${randomBytes(2).toString('hex')}`;
    for (let subnet = 0; subnet < 5; subnet++) {
      expect((await create(`${site}:${subnet}::1`)).outcome).toBe('created');
    }
    expect(await create(`${site}:ffff:1:2:3:4`)).toEqual({ outcome: 'too_many_pending' });
    const stored = await owner.query<{ network: string }>(
      `SELECT DISTINCT anonymous_writer::text AS network FROM uts.device_codes
       WHERE anonymous_writer = uts.anonymous_writer($1::inet)`,
      [`${site}::1`]
    );
    expect(stored.rows).toHaveLength(1);
  });
});
