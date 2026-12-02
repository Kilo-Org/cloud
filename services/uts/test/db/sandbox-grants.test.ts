import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import {
  type SandboxGrantInput,
  type SandboxGrantStore,
  identityStoreSandboxGrants,
} from '../../src/sandbox/store';
import { TestDatabase } from './harness';

/**
 * The sandbox grant statements (migration 0046, `uts.issue_sandbox_grant` and
 * `uts.mint_sandbox_token`) through the Worker's own store, run as the app login: the binding,
 * the retry, the membership and account rules, the scope and lifetime checks, and the revocation
 * entry an ended grant writes.
 */

let db: TestDatabase;
let owner: pg.Client;
let store: SandboxGrantStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  store = identityStoreSandboxGrants(new IdentityStore(await db.connect('uts_app_a')));
});
afterAll(() => db.drop());

const ORG = randomUUID();
const ACCOUNT = `user-${randomBytes(6).toString('hex')}`;
const SCOPES = ['kilo-api:profile.read', 'kilo-gateway:inference'];

beforeAll(async () => {
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    ACCOUNT,
    `${randomBytes(4).toString('hex')}-sandbox@example.com`,
  ]);
  await owner.query(
    'INSERT INTO uts.org_memberships (org_id, account_id, role, event_version) VALUES ($1, $2, $3, 1)',
    [ORG, ACCOUNT, 'member']
  );
});

function input(overrides: Partial<SandboxGrantInput> = {}): SandboxGrantInput {
  return {
    accountId: ACCOUNT,
    orgId: null,
    sessionId: `session-${randomUUID()}`,
    authorizationId: `auth-${randomUUID()}`,
    allocationId: `alloc-${randomUUID()}`,
    scopes: SCOPES,
    ttlSeconds: 3600,
    ...overrides,
  };
}

describe('uts.issue_sandbox_grant', () => {
  it('issues one active grant bound to the session, authorization, allocation and scopes', async () => {
    const grant = input({ orgId: ORG });
    const result = await store.issue(grant);
    if (result.outcome !== 'issued') throw new Error(`expected issued, got ${result.outcome}`);
    const row = await owner.query(
      `SELECT account_id, authorization_id, allocation_id, allowed_scopes, org_id, status,
              expires_at > now() AS live
       FROM uts.sandbox_grants WHERE id = $1`,
      [result.grantId]
    );
    expect(row.rows).toEqual([
      {
        account_id: ACCOUNT,
        authorization_id: grant.authorizationId,
        allocation_id: grant.allocationId,
        allowed_scopes: SCOPES,
        org_id: ORG,
        status: 'active',
        live: true,
      },
    ]);
  });

  it('answers the same grant id for a retried launch with the same binding', async () => {
    const grant = input();
    const first = await store.issue(grant);
    const again = await store.issue(grant);
    expect(first).toMatchObject({ outcome: 'issued' });
    expect(again).toEqual({ outcome: 'existing', grantId: expect.any(String) });
    if (first.outcome !== 'issued' || again.outcome !== 'existing') throw new Error('unreachable');
    expect(again.grantId).toBe(first.grantId);
    const count = await owner.query(
      'SELECT count(*)::int AS count FROM uts.sandbox_grants WHERE sandbox_session_id = $1',
      [grant.sessionId]
    );
    expect(count.rows[0].count).toBe(1);
  });

  it('refuses a second binding for the same session and writes nothing', async () => {
    const grant = input();
    const first = await store.issue(grant);
    const second = await store.issue({ ...grant, allocationId: 'another-allocation' });
    expect(second).toEqual({ outcome: 'session_conflict' });
    const row = await owner.query(
      'SELECT allocation_id FROM uts.sandbox_grants WHERE sandbox_session_id = $1',
      [grant.sessionId]
    );
    expect(row.rows).toEqual([{ allocation_id: grant.allocationId }]);
    expect(first).toMatchObject({ outcome: 'issued' });
  });

  it('refuses a grant for an organization the account is not an active member of', async () => {
    expect(await store.issue(input({ orgId: randomUUID() }))).toEqual({
      outcome: 'membership_denied',
    });
  });

  it('refuses a grant for a blocked or missing account', async () => {
    const blocked = `user-${randomBytes(6).toString('hex')}`;
    await owner.query(
      'INSERT INTO uts.accounts (id, primary_email, status, blocked_at) VALUES ($1, $2, $3, now())',
      [blocked, `${randomBytes(4).toString('hex')}-blocked@example.com`, 'blocked']
    );
    for (const accountId of [blocked, `user-missing-${randomBytes(4).toString('hex')}`]) {
      expect(await store.issue(input({ accountId }))).toEqual({ outcome: 'account_inactive' });
    }
  });
});

describe('uts.mint_sandbox_token', () => {
  it('mints for a scope of a live grant, capped at 5 minutes, and names the account and org', async () => {
    const issued = await store.issue(input({ orgId: ORG, ttlSeconds: 3600 }));
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    const result = await store.mint({ grantId: issued.grantId, scope: SCOPES[0] });
    expect(result).toMatchObject({
      outcome: 'issued',
      accountId: ACCOUNT,
      orgId: ORG,
      lifetimeSeconds: 300,
    });
    if (result.outcome !== 'issued') throw new Error('unreachable');
    expect(result.tokenId).not.toBe(issued.grantId);
  });

  it('caps the lifetime at the grant remainder when it is shorter than 5 minutes', async () => {
    const issued = await store.issue(input({ ttlSeconds: 60 }));
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    await owner.query(
      `UPDATE uts.sandbox_grants SET expires_at = now() + interval '30 seconds' WHERE id = $1`,
      [issued.grantId]
    );
    const result = await store.mint({ grantId: issued.grantId, scope: SCOPES[0] });
    expect(result).toMatchObject({ outcome: 'issued' });
    if (result.outcome !== 'issued') throw new Error('unreachable');
    expect(result.lifetimeSeconds).toBeLessThanOrEqual(30);
    expect(result.lifetimeSeconds).toBeGreaterThan(0);
  });

  it('refuses a scope the grant does not list', async () => {
    const issued = await store.issue(input());
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    expect(
      await store.mint({ grantId: issued.grantId, scope: 'kilo-api:organizations.read' })
    ).toEqual({ outcome: 'scope_not_granted' });
  });

  it('refuses an unknown grant, an ended grant and an expired grant', async () => {
    expect(await store.mint({ grantId: randomUUID(), scope: SCOPES[0] })).toEqual({
      outcome: 'unknown_grant',
    });

    const ended = await store.issue(input());
    if (ended.outcome !== 'issued') throw new Error('expected issued');
    await owner.query(
      `UPDATE uts.sandbox_grants SET status = 'ended', ended_at = now() WHERE id = $1`,
      [ended.grantId]
    );
    expect(await store.mint({ grantId: ended.grantId, scope: SCOPES[0] })).toEqual({
      outcome: 'grant_ended',
    });

    const expired = await store.issue(input());
    if (expired.outcome !== 'issued') throw new Error('expected issued');
    await owner.query(
      `UPDATE uts.sandbox_grants
       SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'
       WHERE id = $1`,
      [expired.grantId]
    );
    expect(await store.mint({ grantId: expired.grantId, scope: SCOPES[0] })).toEqual({
      outcome: 'grant_ended',
    });
  });

  it('refuses a grant whose account is blocked', async () => {
    const account = `user-${randomBytes(6).toString('hex')}`;
    await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
      account,
      `${randomBytes(4).toString('hex')}-mint@example.com`,
    ]);
    const issued = await store.issue(input({ accountId: account }));
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [account]
    );
    expect(await store.mint({ grantId: issued.grantId, scope: SCOPES[0] })).toEqual({
      outcome: 'account_inactive',
    });
  });

  it('puts an ended grant on the revocation feed until 10 minutes after its expiry', async () => {
    const issued = await store.issue(input({ ttlSeconds: 600 }));
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    await owner.query(
      `UPDATE uts.sandbox_grants SET status = 'ended', ended_at = now() WHERE id = $1`,
      [issued.grantId]
    );
    const row = await owner.query(
      `SELECT kind, subject_id, feed_expires_at >= revoked_at + interval '10 minutes' AS long_enough
       FROM uts.revocations WHERE kind = 'sandbox_grant' AND subject_id = $1`,
      [issued.grantId]
    );
    expect(row.rows).toEqual([
      { kind: 'sandbox_grant', subject_id: issued.grantId, long_enough: true },
    ]);
  });
});
