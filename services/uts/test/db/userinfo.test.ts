import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { identityStoreUserinfo } from '../../src/oauth/userinfo';
import { TestDatabase, insertGatePass } from './harness';

let db: TestDatabase;
let owner: pg.Client;
const waited: Promise<unknown>[] = [];
const context = {
  waitUntil: (promise: Promise<unknown>) => {
    waited.push(promise);
  },
};

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
});
afterAll(async () => {
  await Promise.allSettled(waited);
  await db.drop();
});

describe('identityStoreUserinfo', () => {
  it('reads the account email and its verification from the account sign-in methods', async () => {
    const accountId = `oauth/test-${randomUUID()}`;
    const email = `${randomBytes(4).toString('hex')}@example.test`;
    await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
      accountId,
      email,
    ]);
    const clientId = `https://client.example.test/${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.third_party_clients
        (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
      VALUES ($1, 'Example', '{https://client.example.test/callback}', '{}', now(), now() + interval '1 hour')`,
      [clientId]
    );
    const consent = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
       VALUES ($1, $2, '{uts:openid.email}', $3) RETURNING id`,
      [accountId, clientId, await insertGatePass(owner, accountId, 'third_party_approve')]
    );
    const familyId = randomUUID();
    await owner.query(
      `INSERT INTO uts.third_party_grant_families
         (id, account_id, client_id, consent_id, scopes, org_id, auth_time, amr, expires_at)
       VALUES ($1, $2, $3, $4, '{uts:openid.email}', NULL, now(), '{oauth}', now() + interval '30 days')`,
      [familyId, accountId, clientId, consent.rows[0].id]
    );

    const read = identityStoreUserinfo(db.url('uts_app_a'), context);
    const query = {
      accountId,
      familyId,
      clientId,
      iatSeconds: Math.floor(Date.now() / 1000) - 1,
      kid: 'kid-1',
      includeEmail: true,
    };
    expect(await read(query)).toEqual({ email, emailVerified: false });

    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES ($1, 'google', $2, $3)`,
      [accountId, `subject-${randomUUID()}`, email]
    );
    expect(await read(query)).toEqual({ email, emailVerified: true });
  });
});
