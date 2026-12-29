import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { UTS_EMAIL_CODE_PATH, UTS_EMAIL_LINK_PATH, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { EmailSignIn } from '../../src/signin/email/delivery';
import type { SignInEmail } from '../../src/signin/email/mailer';
import { handleEmailRequest } from '../../src/signin/email/routes';
import { type SignInMethods } from '../../src/signin/flows';
import { readSignInConfig } from '../../src/signin/providers/config';
import type { NetworkContext } from '../../src/signin/store';
import {
  type CompleteSignUpInput,
  type ProviderSignInStore,
  identityStoreProviderSignIn,
} from '../../src/signin/providers/store';
import {
  bindSignupJa4,
  bindSignupJa4Cookie,
  consumeSignupJa4,
  registerSignupJa4,
  signupJa4HashOfReturn,
} from '../../src/signin/signup/ja4';
import { handleSignUpRequest } from '../../src/signin/signup/routes';
import { completeSignUp } from '../../src/signin/signup/store';
import { randomCredential } from '../../src/token/credentials';
import { signInInput } from '../secrets-support';
import { TestDatabase, insertAccount, sqlStateOf } from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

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
  store = identityStoreProviderSignIn(new IdentityStore(app), authorityFixture.sso);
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

/**
 * Waits until the session `pid` waits for a lock, so a test knows the statement it started there
 * is blocked rather than finished or not yet sent. `pg_locks` is readable by every role.
 */
async function waitUntilBlocked(pid: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const { rows } = await owner.query<{ waiting: boolean }>(
        'SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted) AS waiting',
        [pid]
      );
      expect(rows[0]?.waiting).toBe(true);
    },
    { timeout: 5_000 }
  );
}

async function oauthPending(
  subject: string,
  email: string,
  vercelJa4?: string,
  provenAuthTime?: Date
) {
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
    ...(vercelJa4 === undefined ? {} : { vercelJa4 }),
    ...(provenAuthTime === undefined ? {} : { provenAuthTime }),
  });
  if (started === null) throw new Error('expected a pending sign-up');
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
  if (started === null) throw new Error('expected a pending sign-up');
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

describe('Web sign-up JA4 storage', () => {
  it('keeps the first fingerprint and expiry when registration is retried', async () => {
    const txHash = randomBytes(32);
    const identity = new IdentityStore(app);
    const registered = () =>
      owner.query(
        `SELECT ja4, created_at::text, expires_at::text,
                expires_at - created_at = interval '10 minutes' AS ten_minutes
         FROM uts.sign_in_signup_ja4 WHERE tx_hash = $1`,
        [txHash]
      );
    await identity.transaction(tx => registerSignupJa4(tx, txHash, 'first_digest'));
    const first = await registered();
    expect(first.rows).toEqual([
      expect.objectContaining({ ja4: 'first_digest', ten_minutes: true }),
    ]);
    await identity.transaction(tx => registerSignupJa4(tx, txHash, 'different_digest'));
    expect((await registered()).rows).toEqual(first.rows);
  });

  it('binds only one browser under concurrency, consumes once, and excludes expired rows', async () => {
    const txHash = randomBytes(32);
    const digest = 'browser_digest';
    const binderA = randomBytes(32);
    const binderB = randomBytes(32);
    const identity = new IdentityStore(app);
    await identity.transaction(tx => registerSignupJa4(tx, txHash, digest));
    const read = (hash: Uint8Array, binder: Uint8Array) =>
      identity.drizzle(db => consumeSignupJa4(db, hash, binder));
    expect(await read(txHash, binderA)).toBeUndefined();
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.sign_in_signup_ja4 SET bound_at = now() WHERE tx_hash = $1', [txHash])
      )
    ).toBe('23514');

    const other = await db.connect('uts_app_b');
    let browserA: boolean;
    try {
      const [a, b] = await Promise.all([
        identity.transaction(tx => bindSignupJa4(tx, txHash, binderA)),
        new IdentityStore(other).transaction(tx => bindSignupJa4(tx, txHash, binderB)),
      ]);
      browserA = a;
      expect(a).not.toBe(b);
    } finally {
      await other.end();
    }
    const winner = browserA ? binderA : binderB;
    const loser = browserA ? binderB : binderA;
    expect(await read(txHash, loser)).toBeUndefined();
    expect(await read(randomBytes(32), winner)).toBeUndefined();
    expect(await read(txHash, winner)).toBe(digest);
    expect(await read(txHash, winner)).toBeUndefined();
    expect(
      await sqlStateOf(() =>
        app.query(
          'UPDATE uts.sign_in_signup_ja4 SET binder_hash = $2, bound_at = now() WHERE tx_hash = $1',
          [txHash, loser]
        )
      )
    ).toBe('23514');

    await owner.query(
      `UPDATE uts.sign_in_signup_ja4
       SET created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute'
       WHERE tx_hash = $1`,
      [txHash]
    );
    expect(await read(txHash, winner)).toBeUndefined();
    await owner.query(
      'UPDATE uts.sign_in_signup_ja4 SET binder_hash = NULL, bound_at = NULL WHERE tx_hash = $1',
      [txHash]
    );
    expect(await identity.transaction(tx => bindSignupJa4(tx, txHash, winner))).toBe(false);
    expect(
      await sqlStateOf(() =>
        app.query(
          'UPDATE uts.sign_in_signup_ja4 SET binder_hash = $2, bound_at = now() WHERE tx_hash = $1',
          [txHash, winner]
        )
      )
    ).toBe('23514');
  });

  it('refuses binding an unbound row once its 60-second bind window has elapsed', async () => {
    const txHash = randomBytes(32);
    const binder = randomBytes(32);
    const identity = new IdentityStore(app);
    await identity.transaction(tx => registerSignupJa4(tx, txHash, 'stale_bind_digest'));
    await owner.query(
      `UPDATE uts.sign_in_signup_ja4
       SET created_at = now() - interval '61 seconds', expires_at = now() + interval '5 minutes'
       WHERE tx_hash = $1`,
      [txHash]
    );
    expect(await identity.transaction(tx => bindSignupJa4(tx, txHash, binder))).toBe(false);
    expect(
      await sqlStateOf(() =>
        app.query(
          'UPDATE uts.sign_in_signup_ja4 SET binder_hash = $2, bound_at = now() WHERE tx_hash = $1',
          [txHash, binder]
        )
      )
    ).toBe('23514');
  });

  it('B3-34: a bound signal is consumed exactly once and is never rewritten or reopened', async () => {
    const txHash = randomBytes(32);
    const binder = randomBytes(32);
    const identity = new IdentityStore(app);
    await identity.transaction(tx => registerSignupJa4(tx, txHash, 'one_shot_digest'));
    expect(await identity.transaction(tx => bindSignupJa4(tx, txHash, binder))).toBe(true);
    const before = await owner.query<{ bound_at: string }>(
      'SELECT bound_at::text FROM uts.sign_in_signup_ja4 WHERE tx_hash = $1',
      [txHash]
    );

    const other = await db.connect('uts_app_b');
    try {
      const results = await Promise.all([
        identity.transaction(tx => consumeSignupJa4(tx, txHash, binder)),
        new IdentityStore(other).transaction(tx => consumeSignupJa4(tx, txHash, binder)),
      ]);
      expect(results.filter(result => result !== undefined)).toEqual(['one_shot_digest']);
    } finally {
      await other.end();
    }

    const { rows } = await owner.query<{ consumed: boolean; bound_at: string }>(
      `SELECT consumed_at IS NOT NULL AS consumed, bound_at::text
       FROM uts.sign_in_signup_ja4 WHERE tx_hash = $1`,
      [txHash]
    );
    expect(rows).toEqual([{ consumed: true, bound_at: before.rows[0]?.bound_at }]);
    expect(await identity.drizzle(tx => consumeSignupJa4(tx, txHash, binder))).toBeUndefined();
    for (const statement of [
      'UPDATE uts.sign_in_signup_ja4 SET consumed_at = NULL WHERE tx_hash = $1',
      'UPDATE uts.sign_in_signup_ja4 SET consumed_at = now() WHERE tx_hash = $1',
    ]) {
      expect(await sqlStateOf(() => app.query(statement, [txHash]))).toBe('23514');
    }
  });

  it('B3-34: consumption never touches an unbound row or the binding of a bound one', async () => {
    const txHash = randomBytes(32);
    const binder = randomBytes(32);
    const identity = new IdentityStore(app);
    await identity.transaction(tx => registerSignupJa4(tx, txHash, 'unbound_digest'));
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.sign_in_signup_ja4 SET consumed_at = now() WHERE tx_hash = $1', [
          txHash,
        ])
      )
    ).toBe('23514');
    expect(await identity.transaction(tx => bindSignupJa4(tx, txHash, binder))).toBe(true);
    expect(
      await sqlStateOf(() =>
        app.query(
          `UPDATE uts.sign_in_signup_ja4 SET consumed_at = now(), binder_hash = $2
           WHERE tx_hash = $1`,
          [txHash, randomBytes(32)]
        )
      )
    ).toBe('23514');
    expect(await identity.drizzle(tx => consumeSignupJa4(tx, txHash, binder))).toBe(
      'unbound_digest'
    );
  });
});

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

  it('snapshots only a valid Vercel fingerprint in the pending row', async () => {
    const { id, cookieHash } = await oauthPending(randomUUID(), address(), 'registered_digest');
    expect(await store.readSignUp(id, cookieHash)).toMatchObject({
      vercelJa4: 'registered_digest',
    });
    await expect(oauthPending(randomUUID(), address(), 'Invalid digest!')).rejects.toMatchObject({
      sqlState: '23514',
    });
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
      `SELECT amr::text[] AS amr, proven_auth_time FROM uts.browser_sessions WHERE account_id = $1`,
      [accountId]
    );
    expect(session.rows).toEqual([{ amr: ['oauth'], proven_auth_time: null }]);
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

  it('keeps the upstream authentication time through OAuth sign-up', async () => {
    const email = address();
    const subject = randomUUID();
    const accountId = await accountWithMethod('google', subject, email);
    const proven = new Date(Date.now() - 300_000);
    const { id, cookieHash } = await oauthPending(subject, email, undefined, proven);
    const result = await store.completeSignUp(completion(id, cookieHash, accountId));
    if (result.outcome !== 'signed_in') throw new Error(result.outcome);
    const { rows } = await owner.query<{ proven_auth_time: Date }>(
      'SELECT proven_auth_time FROM uts.browser_sessions WHERE id = $1',
      [result.signedIn.sessionId]
    );
    expect(rows[0]?.proven_auth_time).toEqual(proven);
  });

  it('dates an email sign-up as proven when its card opened, not when it is submitted', async () => {
    const email = address();
    const accountId = await accountWithMethod('email', email, email);
    const { id, cookieHash } = await emailPending(email);
    await owner.query(
      `UPDATE uts.sign_in_pending_signups
       SET created_at = now() - interval '8 minutes', expires_at = now() + interval '2 minutes'
       WHERE id = $1`,
      [id]
    );
    expect((await store.completeSignUp(completion(id, cookieHash, accountId))).outcome).toBe(
      'signed_in'
    );
    const { rows } = await owner.query<{ proven_seconds_ago: number }>(
      `SELECT extract(epoch FROM auth_time - proven_auth_time)::int AS proven_seconds_ago
       FROM uts.browser_sessions WHERE account_id = $1`,
      [accountId]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].proven_seconds_ago).toBeGreaterThanOrEqual(479);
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
    const ownerAccount = await accountWithMethod('google', subject, email);
    const other = await insertAccount(owner);
    const { id, cookieHash } = await oauthPending(subject, email);
    expect(await store.completeSignUp(completion(id, cookieHash, other))).toEqual({
      outcome: 'link_required',
    });
    expect(await store.readSignUp(id, cookieHash)).not.toBeNull();
    for (const account of [ownerAccount, other]) {
      const sessions = await owner.query(
        `SELECT count(*)::int AS n FROM uts.browser_sessions WHERE account_id = $1`,
        [account]
      );
      expect(sessions.rows[0].n).toBe(0);
    }
  });

  it('lets exactly one of two concurrent completions win', async () => {
    const email = address();
    const subject = randomUUID();
    const accountId = await accountWithMethod('google', subject, email);
    const { id, cookieHash } = await oauthPending(subject, email);
    const firstClient = await db.connect('uts_app_a');
    const secondClient = await db.connect('uts_app_b');
    const secondPid = (await secondClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
      .rows[0].pid;
    const second = identityStoreProviderSignIn(
      new IdentityStore(secondClient),
      authorityFixture.sso
    );
    // The first transaction completes the row and keeps its lock; the second is proven blocked on
    // it before the first commits, so a completion without `FOR UPDATE` fails this test rather
    // than racing. The loser then finds the row consumed.
    const { first, contender } = await new IdentityStore(firstClient).transaction(async tx => {
      const [{ primary_email: primaryEmail }] = (
        await owner.query<{ primary_email: string }>(
          'select primary_email from uts.accounts where id = $1',
          [accountId]
        )
      ).rows;
      const first = await completeSignUp(tx, completion(id, cookieHash, accountId), {
        checkedAccountId: accountId,
        checkedDomain: primaryEmail.slice(primaryEmail.lastIndexOf('@') + 1).toLowerCase(),
        required: false,
        liveAuthority: async () => ({ outcome: 'not_found' as const }),
      });
      const contender = second.completeSignUp(completion(id, cookieHash, accountId));
      await waitUntilBlocked(secondPid);
      return { first, contender };
    });
    expect(first.outcome).toBe('signed_in');
    expect(await contender).toEqual({ outcome: 'expired' });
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
    for (const column of [
      'email',
      'cookie_hash',
      'admission_id',
      'return_to',
      'subject',
      'vercel_ja4',
    ]) {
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

const ISSUER = UTS_ENDPOINTS.development.issuer;
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ISSUER };
const ROUTE_CONFIG: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'eu',
  relyingParty: { rpId: 'localhost', origins: [ISSUER] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

/** The cookies a response sets, as `name=value` pairs, without attributes. */
function cookiePairs(response: Response): string[] {
  return (response.headers.get('Set-Cookie') ?? '')
    .split(/,\s*(?=__Host-)/)
    .map(value => value.split(';')[0] ?? '');
}

/** The pending id and the binder a redemption's redirect and `Set-Cookie` carry. */
function signUpBinder(response: Response): { id: string; cookie: string } {
  const id = new URL(response.headers.get('Location') ?? '', ISSUER).searchParams.get('id') ?? '';
  const cookie = cookiePairs(response).find(value => value.startsWith('__Host-uts_signup_'));
  if (id === '' || cookie === undefined) throw new Error('the redemption set no binder');
  return { id, cookie };
}

const VERCEL_JA4 = 'vercel_digest';
const ja4Store = {
  bind: (txHash: Uint8Array, binderHash: Uint8Array) =>
    new IdentityStore(app).transaction(tx => bindSignupJa4(tx, txHash, binderHash)),
  read: (txHash: Uint8Array, binderHash: Uint8Array) =>
    new IdentityStore(app).drizzle(db => consumeSignupJa4(db, txHash, binderHash)),
};

async function signupSignal() {
  const returnTo = `/authorize?${new URLSearchParams({
    client_id: 'kilo-web',
    redirect_uri: 'http://localhost:3000/api/auth/uts/callback',
    state: randomCredential(),
    code_challenge: randomCredential(),
    code_challenge_method: 'S256',
  }).toString()}`;
  const hash = signupJa4HashOfReturn(ROUTE_CONFIG, returnTo);
  if (hash === null) throw new Error('test URL did not identify a Web sign-up');
  const txHash = await hash;
  await new IdentityStore(app).transaction(tx => registerSignupJa4(tx, txHash, VERCEL_JA4));
  const cookie = (await bindSignupJa4Cookie(ja4Store, ROUTE_CONFIG, returnTo))?.split(';')[0];
  if (cookie === undefined) throw new Error('test browser did not bind the JA4 signal');
  return { returnTo, cookie };
}

/**
 * The real routes against the real Postgres store: the start stores the code and link, the
 * redemption issues the create card's row and binder, and the card's own completion signs the
 * proved mailbox in. The only stand-in is the create, which imports the Web account the real
 * redemption would find mirrored.
 */
describe('email sign-up routes over the real store', () => {
  function routes() {
    const mail: SignInEmail[] = [];
    let created: string | undefined;
    const email: EmailSignIn = {
      status: 'on',
      hashKey: new Uint8Array(32).fill(3),
      delivery: {
        kind: 'recording',
        mailer: async message => {
          mail.push(message);
          return 'sent';
        },
      },
    };
    const methods: SignInMethods = {
      config: ROUTE_CONFIG,
      settings: readSignInConfig(signInInput({}), ROUTE_CONFIG),
      store: work =>
        work(identityStoreProviderSignIn(new IdentityStore(app), authorityFixture.sso)),
      email,
      resolve: async () => ({ outcome: 'missing' as const }),
      signupJa4: ja4Store,
      create: async input => {
        if (input.provider !== 'email') return { outcome: 'invalid_email' as const };
        created = await accountWithMethod('email', input.email, input.email);
        return { outcome: 'ready' as const, accountId: created };
      },
    };
    return { methods, mail, account: () => created };
  }

  async function start(
    methods: SignInMethods,
    mail: SignInEmail[],
    email: string,
    returnTo: string
  ) {
    const response = await handleEmailRequest(
      new Request(`${ISSUER}/signin/email/start`, {
        method: 'POST',
        headers: FORM,
        body: new URLSearchParams({
          email,
          return_to: returnTo,
        }).toString(),
      }),
      '/signin/email/start',
      methods
    );
    if (response === null) throw new Error('the start route refused the request');
    expect(response.status).toBe(200);
    const message = mail.at(-1);
    if (message === undefined) throw new Error('the start sent no mail');
    return {
      message,
      cookie: cookiePairs(response).find(value => value.startsWith('__Host-uts_email_')),
    };
  }

  async function confirm(methods: SignInMethods, id: string, cookie: string) {
    const card = new Request(`${ISSUER}/signin/create?id=${id}`, { headers: { Cookie: cookie } });
    const shown = await handleSignUpRequest(card, '/signin/create', methods);
    if (shown === null) throw new Error('the card route refused the request');
    expect(shown.status).toBe(200);
    const html = await shown.text();
    expect(html).toContain('<h1 id="page-title">Create your Kilo account</h1>');
    expect(html).not.toContain('cf-turnstile');
    const posted = await handleSignUpRequest(
      new Request(`${ISSUER}/signin/create`, {
        method: 'POST',
        headers: { ...FORM, 'CF-Connecting-IP': '203.0.113.51', Cookie: cookie },
        body: new URLSearchParams({ id }).toString(),
      }),
      '/signin/create',
      methods
    );
    if (posted === null) throw new Error('the card route refused the request');
    expect(posted.status).toBe(303);
    expect(cookiePairs(posted).some(value => value.startsWith('__Host-uts_session='))).toBe(true);
  }

  async function sessions(accountId: string): Promise<{ amr: string[] }[]> {
    const { rows } = await owner.query<{ amr: string[] }>(
      'SELECT amr::text[] AS amr FROM uts.browser_sessions WHERE account_id = $1',
      [accountId]
    );
    return rows;
  }

  it('redeems the real email code, signs the card in and refuses the spent code', async () => {
    const { methods, mail, account } = routes();
    const email = address();
    const signal = await signupSignal();
    const started = await start(methods, mail, email, signal.returnTo);
    if (started.message.code === null) throw new Error('the start sent no code');
    if (started.cookie === undefined) throw new Error('the start set no binder cookie');
    // The browser that started the email holds its binder, so the code follows the stored return.
    const redeemed = await handleEmailRequest(
      new Request(`${ISSUER}${UTS_EMAIL_CODE_PATH}`, {
        method: 'POST',
        headers: {
          ...FORM,
          'CF-Connecting-IP': '203.0.113.51',
          Cookie: `${signal.cookie}; ${started.cookie}`,
        },
        body: new URLSearchParams({
          email,
          code: started.message.code,
          return_to: '/authorize?client_id=kilo-mobile',
        }).toString(),
      }),
      UTS_EMAIL_CODE_PATH,
      methods
    );
    if (redeemed === null) throw new Error('the code route refused the request');
    expect(redeemed.status).toBe(303);
    const { id, cookie } = signUpBinder(redeemed);
    expect(await store.readSignUp(id, sha256(cookie.split('=')[1]))).toMatchObject({
      vercelJa4: VERCEL_JA4,
    });
    await confirm(methods, id, cookie);
    const accountId = account();
    if (accountId === undefined) throw new Error('the card created no account');
    expect(await sessions(accountId)).toEqual([{ amr: ['email_code'] }]);
    const replay = await handleEmailRequest(
      new Request(`${ISSUER}${UTS_EMAIL_CODE_PATH}`, {
        method: 'POST',
        headers: FORM,
        body: new URLSearchParams({ email, code: started.message.code }).toString(),
      }),
      UTS_EMAIL_CODE_PATH,
      methods
    );
    expect(replay?.status).toBe(400);
    expect(await replay?.text()).toContain(
      'That code is not right. If no code is waiting, request a new email.'
    );
  });

  it.each([true, false])(
    'redeems the real email link with JA4 only in the bound browser (%s)',
    async sameBrowser => {
      const { methods, mail, account } = routes();
      const email = address();
      const signal = await signupSignal();
      const started = await start(methods, mail, email, signal.returnTo);
      const token = started.message.link.split('#t=')[1];
      if (token === undefined) throw new Error('the start sent no link token');
      const redeemed = await handleEmailRequest(
        new Request(`${ISSUER}${UTS_EMAIL_LINK_PATH}`, {
          method: 'POST',
          headers: {
            ...FORM,
            'CF-Connecting-IP': '203.0.113.51',
            ...(sameBrowser
              ? { Cookie: [started.cookie, signal.cookie].filter(Boolean).join('; ') }
              : {}),
          },
          body: new URLSearchParams({
            step: 'confirm',
            token,
            other_browser: 'confirmed',
          }).toString(),
        }),
        UTS_EMAIL_LINK_PATH,
        methods
      );
      if (redeemed === null) throw new Error('the link route refused the request');
      expect(redeemed.status).toBe(303);
      const { id, cookie } = signUpBinder(redeemed);
      expect(await store.readSignUp(id, sha256(cookie.split('=')[1]))).toMatchObject({
        vercelJa4: sameBrowser ? VERCEL_JA4 : null,
      });
      await confirm(methods, id, cookie);
      const accountId = account();
      if (accountId === undefined) throw new Error('the card created no account');
      expect(await sessions(accountId)).toEqual([{ amr: ['email_link'] }]);
      const replay = await handleEmailRequest(
        new Request(`${ISSUER}${UTS_EMAIL_LINK_PATH}`, {
          method: 'POST',
          headers: FORM,
          body: new URLSearchParams({ step: 'confirm', token }).toString(),
        }),
        UTS_EMAIL_LINK_PATH,
        methods
      );
      expect(replay?.status).toBe(400);
      expect(await replay?.text()).toContain('This sign-in link expired or was already used.');
    }
  );
});
