import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import type { NetworkContext } from '../../src/signin/store';
import {
  type CompleteSignUpInput,
  type ProviderSignInStore,
  identityStoreProviderSignIn,
} from '../../src/signin/providers/store';
import { TestDatabase, insertAccount, sqlStateOf } from './harness';

/**
 * A pending sign-up (migration 0039) through the Worker's own statements: the row the card reads,
 * the one completion that signs the method in and consumes it, and the refusals that keep a retry
 * safe. Every request runs as the app login, so the privileges 0040 grants are the ones it uses.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let store: ProviderSignInStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  store = identityStoreProviderSignIn(new IdentityStore(app));
});
afterAll(() => db.drop());

const environment = 'development' as const;
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const address = () => `signup-${randomUUID()}@example.test`;
const network: NetworkContext = {
  userAgent: 'test browser',
  clientIp: '192.0.2.10',
  asn: 64500,
  country: 'DE',
  city: 'Berlin',
};

async function oauthPending(subject: string, email: string) {
  const started = await store.beginSignUp({
    environment,
    provider: 'google',
    subject,
    email,
    emailProven: true,
    method: 'oauth',
    turnstilePassed: false,
    returnTo: '/authorize?client_id=kilo-web',
    clientId: 'google-client',
    hostedDomain: 'example.test',
    name: 'New Person',
    imageUrl: 'https://example.test/avatar.png',
  });
  return { ...started, cookieHash: sha256(started.secret) };
}

async function emailPending(email: string) {
  const started = await store.beginSignUp({
    environment,
    provider: 'email',
    subject: email,
    email: email,
    emailProven: true,
    method: 'email_code',
    turnstilePassed: true,
    returnTo: '/signin/done',
    clientId: null,
    hostedDomain: null,
    name: null,
    imageUrl: null,
  });
  return { ...started, cookieHash: sha256(started.secret) };
}

async function accountWithMethod(
  provider: 'google' | 'email',
  subject: string,
  email: string
): Promise<string> {
  const accountId = await insertAccount(owner);
  await owner.query(
    `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
     VALUES ($1, $2, $3, $4)`,
    [accountId, provider, subject, email]
  );
  return accountId;
}

function completion(id: string, cookieHash: Uint8Array, accountId: string): CompleteSignUpInput {
  return {
    environment,
    id,
    cookieHash,
    expectedAccount: accountId,
    sessionTokenHash: sha256(randomBytes(32).toString('base64url')),
    network,
  };
}

describe('pending sign-ups', () => {
  it('stores one proven identity and reads it only with the binder hash', async () => {
    const email = address();
    const subject = randomUUID();
    const { id, secret, cookieHash } = await oauthPending(subject, email);
    const pending = await store.readSignUp(id, cookieHash);
    expect(pending).toMatchObject({
      id,
      provider: 'google',
      subject,
      email,
      emailProven: true,
      method: 'oauth',
      turnstilePassed: false,
      clientId: 'google-client',
      hostedDomain: 'example.test',
      name: 'New Person',
      imageUrl: 'https://example.test/avatar.png',
      returnTo: '/authorize?client_id=kilo-web',
    });
    expect(pending?.admissionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(await store.readSignUp(id, sha256('another secret'))).toBeNull();
    expect(await store.readSignUp(randomUUID(), cookieHash)).toBeNull();
    // The secret itself is never stored.
    const stored = await owner.query(
      'SELECT cookie_hash FROM uts.sign_in_pending_signups WHERE id = $1',
      [id]
    );
    expect(stored.rows[0].cookie_hash.equals(Buffer.from(secret))).toBe(false);
  });

  it('signs the method in once and refuses a second completion', async () => {
    const email = address();
    const subject = randomUUID();
    const accountId = await accountWithMethod('google', subject, email);
    const { id, cookieHash } = await oauthPending(subject, email);
    const first = await store.completeSignUp(completion(id, cookieHash, accountId));
    expect(first).toMatchObject({
      outcome: 'signed_in',
      provider: 'google',
      method: 'oauth',
      signedIn: { accountId, accountCreated: false, methodLinked: false },
    });
    if (first.outcome !== 'signed_in') throw new Error('expected a session');
    const session = await owner.query(
      `SELECT amr::text[] AS amr FROM uts.browser_sessions WHERE account_id = $1`,
      [accountId]
    );
    expect(session.rows).toEqual([{ amr: ['oauth'] }]);
    const consumed = await owner.query(
      'SELECT consumed_at FROM uts.sign_in_pending_signups WHERE id = $1',
      [id]
    );
    expect(consumed.rows[0].consumed_at).not.toBeNull();
    expect(await store.readSignUp(id, cookieHash)).toBeNull();
    expect(await store.completeSignUp(completion(id, cookieHash, accountId))).toEqual({
      outcome: 'expired',
    });
  });

  it('keeps the row and its admission id while the account is not there yet', async () => {
    const email = address();
    const subject = randomUUID();
    const { id, cookieHash } = await oauthPending(subject, email);
    const pending = await store.readSignUp(id, cookieHash);
    expect(await store.completeSignUp(completion(id, cookieHash, 'oauth/missing'))).toEqual({
      outcome: 'account_missing',
    });
    expect(await store.readSignUp(id, cookieHash)).toMatchObject({
      admissionId: pending?.admissionId,
    });
    // The retry that finds the account signs in with the same pending row.
    const accountId = await accountWithMethod('google', subject, email);
    expect(await store.completeSignUp(completion(id, cookieHash, accountId))).toMatchObject({
      outcome: 'signed_in',
      signedIn: { accountId },
    });
  });

  it('refuses an expired row', async () => {
    const email = address();
    const subject = randomUUID();
    const accountId = await accountWithMethod('google', subject, email);
    const { id, cookieHash } = await oauthPending(subject, email);
    await owner.query(
      `UPDATE uts.sign_in_pending_signups
       SET created_at = now() - interval '20 minutes', expires_at = now() - interval '10 minutes'
       WHERE id = $1`,
      [id]
    );
    expect(await store.readSignUp(id, cookieHash)).toBeNull();
    expect(await store.completeSignUp(completion(id, cookieHash, accountId))).toEqual({
      outcome: 'expired',
    });
  });

  it('signs an email sign-up in with its code method', async () => {
    const email = address();
    const accountId = await accountWithMethod('email', email, email);
    const { id, cookieHash } = await emailPending(email);
    expect(await store.completeSignUp(completion(id, cookieHash, accountId))).toMatchObject({
      outcome: 'signed_in',
      provider: 'email',
      method: 'email_code',
    });
    const session = await owner.query(
      `SELECT amr::text[] AS amr FROM uts.browser_sessions WHERE account_id = $1`,
      [accountId]
    );
    expect(session.rows).toEqual([{ amr: ['email_code'] }]);
  });

  it('refuses a completion bound to another account', async () => {
    const email = address();
    const subject = randomUUID();
    await accountWithMethod('google', subject, email);
    const other = await insertAccount(owner);
    const { id, cookieHash } = await oauthPending(subject, email);
    expect(await store.completeSignUp(completion(id, cookieHash, other))).toEqual({
      outcome: 'link_required',
    });
    expect(await store.readSignUp(id, cookieHash)).not.toBeNull();
    const sessions = await owner.query(
      `SELECT count(*)::int AS n FROM uts.browser_sessions WHERE account_id = $1`,
      [other]
    );
    expect(sessions.rows[0].n).toBe(0);
  });

  it('lets exactly one of two concurrent completions win', async () => {
    const email = address();
    const subject = randomUUID();
    const accountId = await accountWithMethod('google', subject, email);
    const { id, cookieHash } = await oauthPending(subject, email);
    const second = identityStoreProviderSignIn(new IdentityStore(await db.connect('uts_app_b')));
    const [first, secondResult] = await Promise.all([
      store.completeSignUp(completion(id, cookieHash, accountId)),
      second.completeSignUp(completion(id, cookieHash, accountId)),
    ]);
    expect([first.outcome, secondResult.outcome].sort()).toEqual(['expired', 'signed_in']);
    const sessions = await owner.query(
      `SELECT count(*)::int AS n FROM uts.browser_sessions WHERE account_id = $1`,
      [accountId]
    );
    expect(sessions.rows[0].n).toBe(1);
  });

  it('never reopens a consumed row', async () => {
    const email = address();
    const subject = randomUUID();
    const accountId = await accountWithMethod('google', subject, email);
    const { id, cookieHash } = await oauthPending(subject, email);
    expect((await store.completeSignUp(completion(id, cookieHash, accountId))).outcome).toBe(
      'signed_in'
    );
    for (const value of ['NULL', 'now()']) {
      expect(
        await sqlStateOf(() =>
          app.query(`UPDATE uts.sign_in_pending_signups SET consumed_at = ${value} WHERE id = $1`, [
            id,
          ])
        )
      ).toBe('23514');
    }
  });

  it('refuses an app insert of the lifetime columns', async () => {
    for (const column of ['created_at', 'consumed_at']) {
      expect(
        await sqlStateOf(() =>
          app.query(
            `INSERT INTO uts.sign_in_pending_signups (admission_id, ${column})
             VALUES (gen_random_uuid(), ${column === 'created_at' ? 'now()' : 'NULL'})`
          )
        )
      ).toBe('42501');
    }
  });

  it('lets the app change only consumed_at, never the identity or the binder', async () => {
    const email = address();
    const { id } = await oauthPending(randomUUID(), email);
    for (const column of ['email', 'cookie_hash', 'admission_id', 'return_to', 'subject']) {
      expect(
        await sqlStateOf(() =>
          app.query(`UPDATE uts.sign_in_pending_signups SET ${column} = ${column} WHERE false`)
        )
      ).toBe('42501');
    }
    expect(
      await sqlStateOf(() =>
        app.query(`DELETE FROM uts.sign_in_pending_signups WHERE id = $1`, [id])
      )
    ).toBe('23514');
  });
});
