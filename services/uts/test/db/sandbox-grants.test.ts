import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type pg from 'pg';
import {
  UTS_ENDPOINTS,
  UTS_SANDBOX_GRANT_ISSUE_SCOPE,
  UTS_SANDBOX_GRANT_PATH,
} from '@kilocode/uts-contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreSubjects, type SubjectStore } from '../../src/subjects/store';
import { StatementFeedEntriesSchema } from '../../src/revocation/entries';
import { handleSandboxRequest } from '../../src/sandbox/routes';
import {
  type SandboxGrantInput,
  type SandboxGrantStore,
  identityStoreSandboxGrants,
} from '../../src/sandbox/store';
import { TestDatabase } from './harness';

/**
 * The sandbox grant statements (migration 0047, `uts.issue_sandbox_grant` and
 * `uts.mint_sandbox_token`) through the Worker's own store, run as the app login: the binding,
 * the retry, the membership and account rules, the scope and lifetime checks, and the revocation
 * entry an ended grant writes.
 */

let db: TestDatabase;
let owner: pg.Client;
let store: SandboxGrantStore;
let subjects: SubjectStore;
let importer: SubjectStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  const identity = new IdentityStore(await db.connect('uts_app_a'));
  store = identityStoreSandboxGrants(identity);
  subjects = identityStoreSubjects(identity);
  importer = identityStoreSubjects(new IdentityStore(await db.connect('uts_import')));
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
    sessionId: `session-${randomUUID()}:0`,
    authorizationId: `auth-${randomUUID()}`,
    allocationId: `alloc-${randomUUID()}`,
    scopes: SCOPES,
    ttlSeconds: 3600,
    requestedAt: new Date(),
    ...overrides,
  };
}

async function freshAccount(): Promise<string> {
  const accountId = `user-${randomBytes(6).toString('hex')}`;
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    accountId,
    `${accountId}@example.com`,
  ]);
  return accountId;
}

/** Lock requests of this database's backends that wait for another holder. */
async function waitingLocks(): Promise<number> {
  const { rows } = await owner.query<{ waiting: number }>(
    `SELECT count(*)::int AS waiting FROM pg_locks AS lock
     JOIN pg_stat_activity AS activity USING (pid)
     WHERE NOT lock.granted AND activity.datname = current_database()`
  );
  return rows[0].waiting;
}

/**
 * Returns once `count` lock requests wait, or once `pending` settled without waiting. Postgres
 * signals no lock wait to a client, so this polls `pg_locks`.
 */
async function untilBlocked(count: number, pending?: Promise<unknown>): Promise<void> {
  let settled = false;
  pending?.then(
    () => (settled = true),
    () => (settled = true)
  );
  while (!settled && (await waitingLocks()) < count) {
    await delay(10);
  }
}

describe('uts.issue_sandbox_grant', () => {
  it('issues one active grant bound to the session, authorization, allocation and scopes', async () => {
    const grant = input({ orgId: ORG });
    const result = await store.issue(grant);
    if (result.outcome !== 'issued') throw new Error(`expected issued, got ${result.outcome}`);
    const row = await owner.query(
      `SELECT account_id, authorization_id, allocation_id, allowed_scopes, org_id, status,
              expires_at > now() AS live, extract(epoch FROM expires_at)::float8 AS expiry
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
        expiry: result.expiresAt,
      },
    ]);
  });

  it('answers the same grant id and persisted expiry for a retried launch with the same binding', async () => {
    const grant = input();
    const first = await store.issue(grant);
    const again = await store.issue(grant);
    if (first.outcome !== 'issued' || again.outcome !== 'existing') throw new Error('unreachable');
    expect(again).toEqual({
      outcome: 'existing',
      grantId: first.grantId,
      expiresAt: first.expiresAt,
    });
    const rows = await owner.query(
      'SELECT extract(epoch FROM expires_at)::float8 AS expiry FROM uts.sandbox_grants WHERE sandbox_session_id = $1',
      [grant.sessionId]
    );
    expect(rows.rows).toEqual([{ expiry: first.expiresAt }]);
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

  it('refuses a session key that is not <session>:<generation> and writes nothing', async () => {
    const session = `session-${randomUUID()}`;
    for (const sessionId of [session, `${session}:`, `${session}:01`, `${session}:x`, ':0']) {
      await expect(store.issue(input({ sessionId }))).rejects.toMatchObject({ sqlState: '22023' });
    }
    const rows = await owner.query(
      'SELECT count(*)::int AS count FROM uts.sandbox_grants WHERE sandbox_session_id LIKE $1',
      [`${session}%`]
    );
    expect(rows.rows).toEqual([{ count: 0 }]);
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

  it('refuses an identical expired binding instead of renewing it', async () => {
    const binding = input();
    const grant = await store.issue(binding);
    if (grant.outcome !== 'issued') throw new Error('expected issued');
    await owner.query(
      "UPDATE uts.sandbox_grants SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE id = $1",
      [grant.grantId]
    );
    expect(await store.issue(binding)).toEqual({ outcome: 'session_conflict' });
  });

  it('indexes organization-bound grants including ended rows', async () => {
    const { rows } = await owner.query(`SELECT pg_get_indexdef(indexrelid) AS definition
      FROM pg_index WHERE indrelid = 'uts.sandbox_grants'::regclass AND indpred IS NULL AND indisvalid`);
    expect(rows).toContainEqual({
      definition: expect.stringContaining('USING btree (account_id, org_id)'),
    });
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
    });
    if (result.outcome !== 'issued') throw new Error('unreachable');
    expect(result.expiresAt - result.issuedAt).toBe(300);
    expect(result.tokenId).not.toBe(issued.grantId);
  });

  it('caps the lifetime at the grant remainder when it is shorter than 5 minutes', async () => {
    const issued = await store.issue(input({ ttlSeconds: 60 }));
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    const { rows } = await owner.query<{ expiry: number }>(
      `UPDATE uts.sandbox_grants SET expires_at = now() + interval '30 seconds' WHERE id = $1
       RETURNING floor(extract(epoch FROM expires_at))::int AS expiry`,
      [issued.grantId]
    );
    const result = await store.mint({ grantId: issued.grantId, scope: SCOPES[0] });
    expect(result).toMatchObject({ outcome: 'issued' });
    if (result.outcome !== 'issued') throw new Error('unreachable');
    expect(result.expiresAt).toBe(rows[0].expiry);
    expect(result.issuedAt).toBeLessThan(result.expiresAt);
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

  it('returns only the removed organization membership sandbox entry to the publisher', async () => {
    const orgId = randomUUID();
    await owner.query(
      "INSERT INTO uts.org_memberships (org_id, account_id, role, event_version) VALUES ($1, $2, 'member', 1)",
      [orgId, ACCOUNT]
    );
    const removed = await store.issue(input({ orgId }));
    const unaffected = await store.issue(input({ orgId: ORG }));
    if (removed.outcome !== 'issued' || unaffected.outcome !== 'issued')
      throw new Error('expected issued');
    const app = await db.connect('uts_app_b');
    await expect(
      app.query("UPDATE uts.sandbox_grants SET status = 'ended', ended_at = now() WHERE id = $1", [
        removed.grantId,
      ])
    ).rejects.toMatchObject({ code: '23514', constraint: 'sandbox_end_audited' });
    const operation = await subjects.syncMembership({
      environment: 'development',
      workload: 'web',
      operationId: randomUUID(),
      subject: ACCOUNT,
      orgId,
      role: null,
      actor: 'system:test',
      sourceVersion: 2,
    });
    if (operation.outcome !== 'applied') throw new Error('expected applied membership removal');
    expect(operation.feedEntries.filter(entry => entry.kind === 'sandbox_grant')).toEqual([
      expect.objectContaining({ id: removed.grantId }),
    ]);
    expect(await store.mint({ grantId: removed.grantId, scope: SCOPES[0] })).toEqual({
      outcome: 'grant_ended',
    });
    expect(await store.mint({ grantId: unaffected.grantId, scope: SCOPES[0] })).toMatchObject({
      outcome: 'issued',
    });
  });

  it.each(['credential removal', 'mailbox quarantine'] as const)(
    'ends live sandbox grants during %s and publishes the resulting revocation',
    async authority => {
      const accountId = `user-${randomUUID()}`;
      const email = `${accountId}@example.test`;
      const provider = authority === 'credential removal' ? 'google' : 'email';
      const providerSubject = provider === 'email' ? email : randomUUID();
      const caller = { environment: 'development', workload: 'web' } as const;
      expect(
        await importer.importAccount({
          ...caller,
          rpId: 'localhost',
          request: {
            app_user_id: accountId,
            primary_email: email,
            status: 'active',
            verified_identities: [
              {
                provider,
                provider_subject: providerSubject,
                verified_email: provider === 'email' ? email : null,
                workos_connection_id: null,
                linked_at: '2025-01-02T03:04:05Z',
              },
            ],
            passkeys: [],
            sso_authority: null,
            source_version: 1,
          },
        })
      ).toEqual({ outcome: 'imported' });
      const grant = await store.issue(input({ accountId }));
      if (grant.outcome !== 'issued') throw new Error('expected issued');

      const operationId = randomUUID();
      const actor = 'system:test';
      const result =
        authority === 'credential removal'
          ? await subjects.syncCredentialRemoval({
              ...caller,
              request: {
                operation_id: operationId,
                subject: accountId,
                source_version: 2,
                actor,
                credential: {
                  kind: 'identity',
                  provider: 'google',
                  provider_subject: providerSubject,
                },
                assurance: { kind: 'not_attested' },
              },
            })
          : await subjects.syncPrimaryEmail({
              ...caller,
              operationId,
              subject: accountId,
              sourceVersion: 2,
              actor,
              primaryEmail: `new-${email}`,
              move: 'unconfirmed',
              revokeEmailAccess: true,
            });
      expect(result).toMatchObject({
        outcome: 'refused',
        error: 'credential_recovery_required',
        feedEntries: expect.arrayContaining([
          expect.objectContaining({ kind: 'sandbox_grant', id: grant.grantId }),
        ]),
      });
      expect(await store.mint({ grantId: grant.grantId, scope: SCOPES[0] })).toEqual({
        outcome: 'grant_ended',
      });
    }
  );

  it('checks live membership on mint independently of the stored grant', async () => {
    const issued = await store.issue(input({ orgId: ORG }));
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    await owner.query('UPDATE uts.sandbox_grants SET org_id = $2 WHERE id = $1', [
      issued.grantId,
      randomUUID(),
    ]);
    expect(await store.mint({ grantId: issued.grantId, scope: SCOPES[0] })).toEqual({
      outcome: 'membership_denied',
    });
  });

  it('does not mint on or before the subject reset cutoff', async () => {
    const accountId = `user-${randomBytes(6).toString('hex')}`;
    await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
      accountId,
      `${accountId}@example.com`,
    ]);
    const issued = await store.issue(input({ accountId }));
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    await owner.query(
      "UPDATE uts.accounts SET revoked_before = now() - interval '1 minute' WHERE id = $1",
      [accountId]
    );
    expect(await store.mint({ grantId: issued.grantId, scope: SCOPES[0] })).toMatchObject({
      outcome: 'issued',
    });
    await owner.query(
      "UPDATE uts.accounts SET revoked_before = now() + interval '1 minute' WHERE id = $1",
      [accountId]
    );
    expect(await store.mint({ grantId: issued.grantId, scope: SCOPES[0] })).toEqual({
      outcome: 'reset_pending',
    });
  });

  it('denies credentials and export at issue and mint and reevaluates destination roles', async () => {
    const scopes = [
      'git-token-service:github-user-authorizations.disconnect',
      'user-data-export:exports.download',
    ];
    const orgId = randomUUID();
    await owner.query(
      "INSERT INTO uts.org_memberships (org_id, account_id, role, event_version) VALUES ($1, $2, 'member', 1)",
      [orgId, ACCOUNT]
    );
    const roleScope = 'ai-attribution:identity.read';
    const issued = await store.issue(input({ orgId, scopes: [roleScope] }));
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    expect(await store.mint({ grantId: issued.grantId, scope: roleScope })).toMatchObject({
      outcome: 'issued',
    });
    for (const scope of scopes) {
      expect(await store.issue(input({ orgId, scopes: [scope] }))).toEqual({
        outcome: 'scope_denied',
      });
      await owner.query(
        'UPDATE uts.sandbox_grants SET allowed_scopes = ARRAY[$2::text] WHERE id = $1',
        [issued.grantId, scope]
      );
      expect(await store.mint({ grantId: issued.grantId, scope })).toEqual({
        outcome: 'scope_not_granted',
      });
    }
    await owner.query(
      'UPDATE uts.sandbox_grants SET allowed_scopes = ARRAY[$2::text] WHERE id = $1',
      [issued.grantId, roleScope]
    );
    await owner.query(
      "UPDATE uts.org_memberships SET role = 'billing_manager' WHERE org_id = $1 AND account_id = $2",
      [orgId, ACCOUNT]
    );
    expect(await store.issue(input({ orgId, scopes: [roleScope] }))).toEqual({
      outcome: 'scope_denied',
    });
    expect(await store.mint({ grantId: issued.grantId, scope: roleScope })).toEqual({
      outcome: 'scope_not_granted',
    });
  });

  it('returns the same feed entry on concurrent bound ends but audits only one transition', async () => {
    const binding = input();
    const issued = await store.issue(binding);
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    const end = { ...binding, environment: 'development' };
    expect(await store.end({ ...end, authorizationId: 'wrong' })).toBeNull();
    const other = identityStoreSandboxGrants(new IdentityStore(await db.connect('uts_app_a')));
    const [first, retry] = await Promise.all([store.end(end), other.end(end)]);
    expect(first).toEqual([expect.objectContaining({ kind: 'sandbox_grant', id: issued.grantId })]);
    expect(retry).toEqual(first);
    const legacy = await db.connect('uts_app_b');
    const {
      rows: [old],
    } = await legacy.query<{ entries: unknown }>(
      'SELECT uts.end_sandbox_grant($1, $2, $3, $4) AS entries',
      [end.environment, end.sessionId, end.authorizationId, end.allocationId]
    );
    expect(first).toEqual(StatementFeedEntriesSchema.parse(old.entries));
    const { rows } = await owner.query(
      "SELECT event_id FROM uts.audit_events WHERE event_type = 'ai.kilo.uts.grant.revoked' AND event #>> '{data,attributes,grantId}' = $1",
      [issued.grantId]
    );
    expect(rows).toHaveLength(1);
  });

  it('rolls back an app retirement that has no matching end audit', async () => {
    const binding = input();
    const issued = await store.issue(binding);
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    const direct = await db.connect('uts_app_b');
    try {
      await direct.query('BEGIN');
      await direct.query(
        `INSERT INTO uts.retired_sandbox_sessions (sandbox_session_id, authorization_id, allocation_id)
         VALUES ($1, $2, $3)`,
        [binding.sessionId, binding.authorizationId, binding.allocationId]
      );
      await direct.query(
        "UPDATE uts.sandbox_grants SET status = 'ended', ended_at = now() WHERE id = $1",
        [issued.grantId]
      );
      await expect(direct.query('COMMIT')).rejects.toMatchObject({
        code: '23514',
        constraint: 'sandbox_end_audited',
      });
      expect(await store.mint({ grantId: issued.grantId, scope: SCOPES[0] })).toMatchObject({
        outcome: 'issued',
      });
      const { rows } = await owner.query('SELECT 1 FROM uts.revocations WHERE subject_id = $1', [
        issued.grantId,
      ]);
      expect(rows).toEqual([]);
    } finally {
      await direct.end();
    }
  });

  it('makes a mint wait for an explicit end that holds the grant row, then refuses it', async () => {
    const binding = input();
    const issued = await store.issue(binding);
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    const ender = await db.connect('uts_app_a');
    try {
      await ender.query('BEGIN');
      await ender.query('SELECT uts.end_sandbox_grant($1, $2, $3, $4)', [
        'development',
        binding.sessionId,
        binding.authorizationId,
        binding.allocationId,
      ]);
      const other = identityStoreSandboxGrants(new IdentityStore(await db.connect('uts_app_a')));
      const minted = other.mint({ grantId: issued.grantId, scope: SCOPES[0] });
      await untilBlocked(1, minted);
      await ender.query('COMMIT');
      expect(await minted).toEqual({ outcome: 'grant_ended' });
    } finally {
      await ender.end();
    }
  });

  it('retires a key before its first issue commits, so a late issue is refused', async () => {
    const binding = input();
    const end = { ...binding, environment: 'development' };
    expect(await store.end(end)).toEqual([]);
    expect(await store.end(end)).toEqual([]);
    expect(await store.end({ ...end, allocationId: 'another-allocation' })).toBeNull();
    expect(await store.issue(binding)).toEqual({ outcome: 'session_conflict' });
    const grants = await owner.query(
      'SELECT count(*)::int AS count FROM uts.sandbox_grants WHERE sandbox_session_id = $1',
      [binding.sessionId]
    );
    expect(grants.rows).toEqual([{ count: 0 }]);
    const retired = await owner.query(
      'SELECT authorization_id, allocation_id FROM uts.retired_sandbox_sessions WHERE sandbox_session_id = $1',
      [binding.sessionId]
    );
    expect(retired.rows).toEqual([
      { authorization_id: binding.authorizationId, allocation_id: binding.allocationId },
    ]);
  });

  it('refuses retiring a key whose grant holds another binding and leaves the grant live', async () => {
    const binding = input();
    const issued = await store.issue(binding);
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    const end = { ...binding, environment: 'development' };
    for (const other of [{ authorizationId: 'other-auth' }, { allocationId: 'other-allocation' }]) {
      expect(await store.end({ ...end, ...other })).toBeNull();
    }
    expect(await store.issue(binding)).toEqual({
      outcome: 'existing',
      grantId: issued.grantId,
      expiresAt: issued.expiresAt,
    });
    expect(await store.end(end)).toEqual([
      expect.objectContaining({ kind: 'sandbox_grant', id: issued.grantId }),
    ]);
    expect(await store.issue(binding)).toEqual({ outcome: 'session_conflict' });
  });

  it('serializes a delayed first issue behind an uncommitted retirement of its key', async () => {
    const binding = input();
    const connection = await db.connect('uts_app_a');
    try {
      const retiring = identityStoreSandboxGrants(new IdentityStore(connection));
      await connection.query('BEGIN');
      expect(await retiring.end({ ...binding, environment: 'development' })).toEqual([]);
      const late = store.issue(binding);
      await untilBlocked(1, late);
      await connection.query('COMMIT');
      expect(await late).toEqual({ outcome: 'session_conflict' });
    } finally {
      await connection.end();
    }
  });

  it('ends a grant whose issue was still uncommitted when the retirement arrived', async () => {
    const binding = input();
    const connection = await db.connect('uts_app_a');
    try {
      const issuing = identityStoreSandboxGrants(new IdentityStore(connection));
      await connection.query('BEGIN');
      const issued = await issuing.issue(binding);
      if (issued.outcome !== 'issued') throw new Error('expected issued');
      const ending = store.end({ ...binding, environment: 'development' });
      await untilBlocked(1, ending);
      await connection.query('COMMIT');
      expect(await ending).toEqual([
        expect.objectContaining({ kind: 'sandbox_grant', id: issued.grantId }),
      ]);
      const row = await owner.query('SELECT status FROM uts.sandbox_grants WHERE id = $1', [
        issued.grantId,
      ]);
      expect(row.rows).toEqual([{ status: 'ended' }]);
    } finally {
      await connection.end();
    }
  });

  it('dates a reset cutoff after a mint that committed while the reset waited', async () => {
    const accountId = await freshAccount();
    const issued = await store.issue(input({ accountId }));
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    const reset = await db.connectAsOwner();
    try {
      await reset.query('BEGIN');
      const token = await store.mint({ grantId: issued.grantId, scope: SCOPES[0] });
      if (token.outcome !== 'issued') throw new Error(`expected issued, got ${token.outcome}`);
      await reset.query(
        "SELECT uts.revoke_everything_of($1, 'account_reset', interval '70 minutes')",
        [accountId]
      );
      // The cutoff is taken once the reset holds the subject lock, after the mint above committed,
      // never at the reset transaction's earlier start.
      const cutoffs = await reset.query<{
        after_start: boolean;
        same_cutoff: boolean;
        cutoff_second: number;
      }>(
        `SELECT account.revoked_before > now() AS after_start,
                account.revoked_before = entry.revoked_before AS same_cutoff,
                floor(extract(epoch FROM entry.revoked_before))::int AS cutoff_second
         FROM uts.accounts AS account
         JOIN uts.revocations AS entry ON entry.kind = 'subject' AND entry.subject_id = account.id
         WHERE account.id = $1`,
        [accountId]
      );
      expect(cutoffs.rows[0]).toMatchObject({ after_start: true, same_cutoff: true });
      expect(cutoffs.rows[0].cutoff_second).toBeGreaterThanOrEqual(token.issuedAt);
      const statement = await reset.query<{ entries: { kind: string; id: string }[] }>(
        'SELECT uts.feed_entries_of_statement() AS entries'
      );
      expect(statement.rows[0].entries).toContainEqual(
        expect.objectContaining({ kind: 'subject', id: accountId })
      );
      await reset.query('COMMIT');
    } finally {
      await reset.end();
    }
  });

  it('refuses an issue that waited while a reset took the subject lock first', async () => {
    const accountId = await freshAccount();
    const holder = await db.connectAsOwner();
    const reset = await db.connectAsOwner();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT uts.lock_subject($1)', [accountId]);
      await reset.query('BEGIN');
      const resetLocked = reset.query('SELECT uts.lock_subject($1)', [accountId]);
      await untilBlocked(1);
      const waiting = identityStoreSandboxGrants(new IdentityStore(await db.connect('uts_app_a')));
      const issued = waiting.issue(input({ accountId }));
      await untilBlocked(2, issued);
      await holder.query('COMMIT');
      await resetLocked;
      await reset.query(
        "SELECT uts.revoke_everything_of($1, 'account_reset', interval '70 minutes')",
        [accountId]
      );
      await reset.query('COMMIT');
      expect(await issued).toEqual({ outcome: 'subject_reset' });
    } finally {
      await holder.end();
      await reset.end();
    }
  });

  // A Worker clock ahead of the store, within the 10-second bound, must not let the launch through.
  it.each([0, 9_000])(
    'refuses an issue whose request arrived before a reset that landed while its caller was verified (Worker clock %i ms ahead)',
    async workerAheadMs => {
      const accountId = await freshAccount();
      const sessionId = `session-${randomUUID()}:0`;
      const response = await handleSandboxRequest(
        new Request(`${UTS_ENDPOINTS.development.issuer}${UTS_SANDBOX_GRANT_PATH}`, {
          method: 'POST',
          body: JSON.stringify({
            sub: accountId,
            session_id: sessionId,
            authorization_id: `auth-${randomUUID()}`,
            allocation_id: `alloc-${randomUUID()}`,
            scopes: SCOPES,
            ttl: 600,
          }),
        }),
        UTS_SANDBOX_GRANT_PATH,
        {
          status: 'on',
          deps: {
            config: {
              environment: 'development',
              endpoints: UTS_ENDPOINTS.development,
              jurisdiction: 'none',
              relyingParty: { rpId: 'localhost', origins: ['http://localhost:3000'] },
              extensionReleaseClient: false,
              managerBaseUrl: null,
              loginRotation: { status: 'off' },
            },
            // The reset commits while the route is still verifying the caller, before any statement.
            callers: async (_authorization, scope) => {
              await owner.query(
                "SELECT uts.revoke_everything_of($1, 'account_reset', interval '70 minutes')",
                [accountId]
              );
              return scope === UTS_SANDBOX_GRANT_ISSUE_SCOPE
                ? { status: 'verified', workload: 'cloud-agent-next' }
                : { status: 'insufficient_scope' };
            },
            sign: async () => ({ status: 'unavailable' }),
            grants: async work => await work(store),
            publish: async () => 'published',
            now: () => Date.now() + workerAheadMs,
          },
        }
      );
      expect(response?.status).toBe(403);
      expect(await response?.json()).toEqual({
        error: 'access_denied',
        error_description: 'subject_reset',
      });
      const rows = await owner.query(
        'SELECT count(*)::int AS count FROM uts.sandbox_grants WHERE sandbox_session_id = $1',
        [sessionId]
      );
      expect(rows.rows).toEqual([{ count: 0 }]);
    }
  );

  it('grants EXECUTE on exactly the issue signature that takes the request start', async () => {
    const { rows } = await owner.query(
      `SELECT pg_get_function_identity_arguments(p.oid) AS arguments,
              has_function_privilege('uts_app', p.oid, 'EXECUTE') AS app_executes
       FROM pg_proc AS p
       WHERE p.pronamespace = 'uts'::regnamespace AND p.proname = 'issue_sandbox_grant'`
    );
    expect(rows).toEqual([
      {
        arguments:
          'p_account_id text, p_org_id uuid, p_session_id text, p_authorization_id text, p_allocation_id text, p_scopes text[], p_ttl_seconds integer, p_requested_at timestamp with time zone',
        app_executes: true,
      },
    ]);
  });
});
