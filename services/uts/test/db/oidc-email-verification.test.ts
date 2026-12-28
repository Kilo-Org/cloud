import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { UTS_ACCOUNT_AUDIENCE, UTS_OPENID_EMAIL_SCOPE, tokenKid } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore, type WaitUntil } from '../../src/db/client';
import { type GrantStore, identityStoreGrants } from '../../src/grants/store';
import { identityStoreUserinfo, type UserinfoRead } from '../../src/oauth/userinfo';
import { TestDatabase, insertGatePass } from './harness';
import { AuthorityFixture } from './sso-stub';

/**
 * The ID Token email claim of an authorization-code exchange and `/userinfo` read one shared
 * email-verification predicate over `sign_in_methods`, so the two OIDC surfaces cannot drift.
 */

let db: TestDatabase;
let owner: pg.Client;
let grants: GrantStore;
let readUserinfo: UserinfoRead;
const pending: Promise<unknown>[] = [];

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  grants = identityStoreGrants(
    new IdentityStore(await db.connect('uts_app_a')),
    new AuthorityFixture().ports
  );
  const context: WaitUntil = {
    waitUntil(promise) {
      pending.push(promise);
    },
  };
  readUserinfo = identityStoreUserinfo(db.url('uts_app_a'), context);
});
afterAll(async () => {
  await Promise.allSettled(pending);
  await db.drop();
});

const sha256 = (value: string) => createHash('sha256').update(value).digest();
const token = () => randomBytes(32).toString('base64url');
const KID = tokenKid(1, 'A'.repeat(43));

async function seed(verified: boolean) {
  const accountId = randomUUID();
  const email = `oidc-${randomUUID()}@example.com`;
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    accountId,
    email,
  ]);
  if (verified) {
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES ($1, 'email', $2, $3)`,
      [accountId, `email:${accountId}`, email]
    );
  }

  const clientId = `https://client.example.com/${randomUUID()}`;
  const redirectUri = 'https://client.example.com/callback';
  await owner.query(
    `INSERT INTO uts.third_party_clients
       (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
     VALUES (
       $1, 'Example', '{https://client.example.com/callback}', '{}',
       now(), now() + interval '1 hour'
     )`,
    [clientId]
  );
  const consent = await owner.query<{ id: string }>(
    `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
     VALUES ($1, $2, '{${UTS_OPENID_EMAIL_SCOPE}}', $3) RETURNING id`,
    [accountId, clientId, await insertGatePass(owner, accountId, 'third_party_approve')]
  );

  const code = token();
  const challenge = sha256(token()).toString('base64url');
  const issued = await grants.issueCode({
    environment: 'development',
    codeHash: sha256(code),
    client: { kind: 'third_party', clientId, consentId: consent.rows[0].id },
    accountId,
    browserSessionId: null,
    redirectUri,
    audiences: [UTS_ACCOUNT_AUDIENCE],
    scopes: [UTS_OPENID_EMAIL_SCOPE],
    orgId: null,
    codeChallenge: challenge,
    authTime: new Date(),
    amr: ['oauth'],
  });
  expect(issued).toMatchObject({ outcome: 'issued' });

  const familyId = randomUUID();
  const exchanged = await grants.exchangeCode({
    environment: 'development',
    codeHash: sha256(code),
    clientId,
    redirectUri,
    codeChallenge: challenge,
    binding: { kind: 'third_party' },
    grantId: familyId,
    refreshTokenHash: sha256(token()),
    scopes: null,
    resources: null,
  });
  if (exchanged.outcome !== 'issued') throw new Error('the code exchange did not issue');

  const userinfo = await readUserinfo({
    accountId,
    familyId,
    clientId,
    iatSeconds: Math.floor(Date.now() / 1000),
    kid: KID,
    includeEmail: true,
  });
  return { email, idTokenEmail: exchanged.oidc?.email, userinfo };
}

describe('OIDC email verification', () => {
  it('reports the same email_verified value in the ID Token and /userinfo', async () => {
    const verified = await seed(true);
    expect(verified.idTokenEmail).toEqual({ address: verified.email, verified: true });
    expect(verified.userinfo).toEqual({ email: verified.email, emailVerified: true });

    const unverified = await seed(false);
    expect(unverified.idTokenEmail).toEqual({ address: unverified.email, verified: false });
    expect(unverified.userinfo).toEqual({ email: unverified.email, emailVerified: false });
  });

  it('stops serving /userinfo immediately when the third-party client is blocked', async () => {
    const accountId = randomUUID();
    const email = `oidc-blocked-${randomUUID()}@example.com`;
    await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
      accountId,
      email,
    ]);
    const clientId = `https://client.example.com/${randomUUID()}`;
    const redirectUri = 'https://client.example.com/callback';
    await owner.query(
      `INSERT INTO uts.third_party_clients
         (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
       VALUES (
         $1, 'Example', '{https://client.example.com/callback}', '{}',
         now(), now() + interval '1 hour'
       )`,
      [clientId]
    );
    const consent = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
       VALUES ($1, $2, '{${UTS_OPENID_EMAIL_SCOPE}}', $3) RETURNING id`,
      [accountId, clientId, await insertGatePass(owner, accountId, 'third_party_approve')]
    );
    const code = token();
    const challenge = sha256(token()).toString('base64url');
    expect(
      await grants.issueCode({
        environment: 'development',
        codeHash: sha256(code),
        client: { kind: 'third_party', clientId, consentId: consent.rows[0].id },
        accountId,
        browserSessionId: null,
        redirectUri,
        audiences: [UTS_ACCOUNT_AUDIENCE],
        scopes: [UTS_OPENID_EMAIL_SCOPE],
        orgId: null,
        codeChallenge: challenge,
        authTime: new Date(),
        amr: ['oauth'],
      })
    ).toMatchObject({ outcome: 'issued' });

    const familyId = randomUUID();
    const exchanged = await grants.exchangeCode({
      environment: 'development',
      codeHash: sha256(code),
      clientId,
      redirectUri,
      codeChallenge: challenge,
      binding: { kind: 'third_party' },
      grantId: familyId,
      refreshTokenHash: sha256(token()),
      scopes: null,
      resources: null,
    });
    expect(exchanged.outcome).toBe('issued');

    const query = {
      accountId,
      familyId,
      clientId,
      iatSeconds: Math.floor(Date.now() / 1000),
      kid: KID,
      includeEmail: true,
    };
    expect(await readUserinfo(query)).toEqual({ email, emailVerified: false });

    await owner.query(
      `UPDATE uts.third_party_clients SET status = 'blocked' WHERE client_id = $1`,
      [clientId]
    );
    expect(await readUserinfo(query)).toBeNull();
  });
});
