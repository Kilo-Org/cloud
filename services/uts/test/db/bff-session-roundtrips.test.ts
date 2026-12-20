import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { KILO_WEB_CLIENT_ID } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readIssuerBrowserSession } from '../../src/bff/issuer-session';
import { exchangeWebCode } from '../../src/bff/session-exchange';
import { lockWebSessionForWriteWithAssertion } from '../../src/bff/session-queries';
import type { WebCodeInput } from '../../src/bff/store';
import { IdentityStore } from '../../src/db/client';
import { TestDatabase, insertAccount } from './harness';

/** The collapsed browser-session statements, run against the migrated schema. */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let store: IdentityStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  store = new IdentityStore(app);
});
afterAll(() => db.drop());

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest();
const token = () => randomBytes(32).toString('base64url');
const REDIRECT = 'https://example.test/api/auth/uts/callback';
const assertion = () => ({
  jkt: randomBytes(32),
  jti: `jti-${randomUUID()}`,
  expiresAt: new Date(Date.now() + 300_000),
});

async function dbNow(): Promise<Date> {
  const { rows } = await owner.query<{ now: Date }>('SELECT now() AS now');
  return rows[0].now;
}

async function insertSession(
  accountId: string,
  handle?: string,
  handleAuthSecondsAgo = 0
): Promise<{ id: string; tokenHash: Buffer }> {
  const tokenHash = sha256(token());
  if (handle === undefined) {
    const { rows } = await owner.query<{ id: string }>(
      `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
       VALUES ($1, $2, now(), '{oauth}', now() + interval '14 days', now() + interval '29 days')
       RETURNING id`,
      [accountId, tokenHash]
    );
    return { id: rows[0].id, tokenHash };
  }
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at,
       handle_hash, handle_issued_at, handle_auth_time, handle_amr)
     VALUES ($1, $2, now(), '{oauth}', now() + interval '14 days', now() + interval '29 days',
       $3, now() - make_interval(secs => $4), now() - make_interval(secs => $4), '{oauth}')
     RETURNING id`,
    [accountId, tokenHash, sha256(handle), handleAuthSecondsAgo]
  );
  return { id: rows[0].id, tokenHash };
}

describe('selected-organization issuer read', () => {
  it('executes the fence and live snapshot statements without a SQL syntax error', async () => {
    const accountId = await insertAccount(owner);
    const session = await insertSession(accountId);
    const found = await store.transaction(tx =>
      readIssuerBrowserSession(
        tx,
        session.tokenHash,
        { organizationId: randomUUID(), requireSso: false },
        null,
        { renew: false }
      )
    );
    expect(found).toMatchObject({ sessionId: session.id, accountId });
    const missing = await store.transaction(tx =>
      readIssuerBrowserSession(
        tx,
        sha256(token()),
        { organizationId: randomUUID(), requireSso: false },
        null,
        { renew: false }
      )
    );
    expect(missing).toBeNull();
  });
});

describe('browser-session write lock with assertion', () => {
  it('locks the handle subject, spends the proof once and spends an unknown handle assertion', async () => {
    const accountId = await insertAccount(owner);
    const handle = token();
    const session = await insertSession(accountId, handle);
    const use = assertion();

    const first = await store.transaction(tx =>
      lockWebSessionForWriteWithAssertion(tx, sha256(handle), use)
    );
    expect(first.state).toMatchObject({
      sessionLive: true,
      accountActive: true,
      session: { id: session.id, accountId },
    });
    expect(first.proofAccepted).toBe(true);

    const replay = await store.transaction(tx =>
      lockWebSessionForWriteWithAssertion(tx, sha256(handle), use)
    );
    expect(replay.proofAccepted).toBe(false);

    const unknownUse = assertion();
    const unknown = await store.transaction(tx =>
      lockWebSessionForWriteWithAssertion(tx, sha256(token()), unknownUse)
    );
    expect(unknown).toEqual({ state: undefined, proofAccepted: true });
    const { rows } = await owner.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM uts.dpop_proofs WHERE jti = $1',
      [unknownUse.jti]
    );
    expect(rows[0].count).toBe('1');
  });
});

describe('browser authorization-code exchange', () => {
  it('consumes the code and rotates the handle in one CTE', async () => {
    const accountId = await insertAccount(owner);
    const session = await insertSession(accountId);
    const code = token();
    const challenge = sha256(token()).toString('base64url');
    await owner.query(
      `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id,
         browser_session_id, redirect_uri, scopes, code_challenge, auth_time, amr, expires_at)
       VALUES ($1, $2, 'first_party', $3, $4, $5, '{uts:browser-session.read}', $6, now(), '{oauth}',
         now() + interval '50 seconds')`,
      [sha256(code), KILO_WEB_CLIENT_ID, accountId, session.id, REDIRECT, challenge]
    );
    const handle = token();
    const input: WebCodeInput = {
      environment: 'development',
      codeHash: sha256(code),
      clientId: KILO_WEB_CLIENT_ID,
      redirectUri: REDIRECT,
      codeChallenge: challenge,
      assertion: assertion(),
      handleHash: sha256(handle),
      scopes: null,
      resources: null,
    };

    const result = await store.transaction(tx => exchangeWebCode(tx, input, null));
    expect(result.outcome).toBe('issued');

    const stored = await owner.query<{ status: string; handle_hash: Buffer }>(
      `SELECT c.status, s.handle_hash
       FROM uts.authorization_codes AS c
       JOIN uts.browser_sessions AS s ON s.id = c.browser_session_id
       WHERE c.code_hash = $1`,
      [sha256(code)]
    );
    expect(stored.rows[0].status).toBe('consumed');
    expect(Buffer.from(stored.rows[0].handle_hash).equals(sha256(handle))).toBe(true);
  });

  it('pre-validates recovery before spending the assertion and commits a valid recovery', async () => {
    const accountId = await insertAccount(owner);
    const handle = token();
    const session = await insertSession(accountId, handle, 20);
    const code = token();
    const challenge = sha256(token()).toString('base64url');
    await owner.query(
      `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id,
         browser_session_id, redirect_uri, scopes, code_challenge, auth_time, amr, created_at,
         expires_at, status, consumed_at, grant_id)
       VALUES ($1, $2, 'first_party', $3, $4, $5, '{uts:browser-session.read}', $6,
         now() - interval '60 seconds', '{oauth}', now() - interval '10 seconds',
         now() + interval '40 seconds', 'consumed', now() - interval '5 seconds', $7)`,
      [sha256(code), KILO_WEB_CLIENT_ID, accountId, session.id, REDIRECT, challenge, randomUUID()]
    );
    const freshAfter = new Date((await dbNow()).getTime() - 120_000);
    const refusedUse = assertion();
    const refused = await store.transaction(tx =>
      exchangeWebCode(
        tx,
        {
          environment: 'development',
          codeHash: sha256(code),
          clientId: KILO_WEB_CLIENT_ID,
          redirectUri: REDIRECT,
          codeChallenge: sha256(token()).toString('base64url'),
          assertion: refusedUse,
          handleHash: sha256(handle),
          scopes: null,
          resources: null,
          recovery: { subject: accountId, freshAfter },
        },
        null
      )
    );
    expect(refused).toEqual({ outcome: 'invalid_grant' });
    const unspent = await owner.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM uts.dpop_proofs WHERE jti = $1',
      [refusedUse.jti]
    );
    expect(unspent.rows[0].count).toBe('0');

    const accepted = await store.transaction(tx =>
      exchangeWebCode(
        tx,
        {
          environment: 'development',
          codeHash: sha256(code),
          clientId: KILO_WEB_CLIENT_ID,
          redirectUri: REDIRECT,
          codeChallenge: challenge,
          assertion: assertion(),
          handleHash: sha256(handle),
          scopes: null,
          resources: null,
          recovery: { subject: accountId, freshAfter },
        },
        null
      )
    );
    expect(accepted.outcome).toBe('issued');
  });
});
