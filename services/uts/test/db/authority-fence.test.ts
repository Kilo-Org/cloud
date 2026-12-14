import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { type SandboxGrantInput, identityStoreSandboxGrants } from '../../src/sandbox/store';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { TestDatabase } from './harness';
import { AuthorityFixture } from './sso-stub';

/**
 * The versioned org-authority fence: a prefetched `member` answer read at user-stream
 * `authority_version = V` must not mint after a subject operation committed at `V + 1`
 * (a membership removal the answer cannot have seen). The mint refuses retryable
 * (`40001`) so the caller re-prefetches, and issues nothing. An answer with no version
 * (old Web) dual-accepts, and a fresh answer at or above the newest operation mints.
 */

const fixture = new AuthorityFixture();
const ORG = randomUUID();
const ACCOUNT = `fence-${randomUUID()}`;
const VERSION = 41;

let db: TestDatabase;
let owner: pg.Client;
let identity: IdentityStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  identity = new IdentityStore(await db.connect('uts_app_a'));
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    ACCOUNT,
    `${randomUUID()}@example.test`,
  ]);
  fixture.member(ACCOUNT, ORG, 'member');
});
afterAll(() => db.drop());

/** Ports whose orgs answer carries `authority_version`, or none for an old Web. */
function portsAt(version: number | undefined): AuthorityPorts {
  return {
    orgs: async input => {
      const answer = await fixture.orgs(input);
      return answer.outcome === 'ok' && version !== undefined
        ? { ...answer, authority_version: version }
        : answer;
    },
    sso: fixture.sso,
  };
}

function grantInput(): SandboxGrantInput {
  return {
    accountId: ACCOUNT,
    orgId: ORG,
    sessionId: `session-${randomUUID()}:0`,
    authorizationId: `auth-${randomUUID()}`,
    allocationId: `alloc-${randomUUID()}`,
    scopes: ['kilo-api:profile.read'],
    ttlSeconds: 3600,
    requestedAt: new Date(),
  };
}

async function grantCount(): Promise<number> {
  const { rows } = await owner.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM uts.sandbox_grants WHERE account_id = $1',
    [ACCOUNT]
  );
  return rows[0].count;
}

describe('versioned org-authority fence', () => {
  it('refuses retryable and issues nothing when a newer subject operation fences the answer', async () => {
    // A membership-sync operation commits at VERSION + 1 after the answer at VERSION was read.
    await owner.query(
      `INSERT INTO uts.subject_operations
         (operation_id, operation, target, source_version, feed_entries, created_at, expires_at)
       VALUES ($1, 'membership_sync', $2, $3, '[]'::jsonb, now(), now() + interval '7 days')`,
      [randomUUID(), ACCOUNT, VERSION + 1]
    );
    const store = identityStoreSandboxGrants(identity, portsAt(VERSION), 'development');
    await expect(store.issue(grantInput())).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(await grantCount()).toBe(0);
  });

  it('dual-accepts an answer with no authority version (old Web)', async () => {
    const store = identityStoreSandboxGrants(identity, portsAt(undefined), 'development');
    await expect(store.issue(grantInput())).resolves.toMatchObject({ outcome: 'issued' });
  });

  it('mints on a fresh answer at the newest subject operation version', async () => {
    const store = identityStoreSandboxGrants(identity, portsAt(VERSION + 1), 'development');
    await expect(store.issue(grantInput())).resolves.toMatchObject({ outcome: 'issued' });
    expect(await grantCount()).toBe(2);
  });
});
