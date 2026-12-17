import { AuditEventSchema } from '@kilocode/sts-contracts';
import { UTS_ORG_ROLES, utsScopeEntry } from '@kilocode/uts-contracts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { identityStoreSubjects, type SubjectStore } from '../../src/subjects/store';
import {
  type SandboxGrantInput,
  type SandboxGrantStore,
  identityStoreSandboxGrants,
} from '../../src/sandbox/store';
import { TestDatabase } from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

/**
 * The sandbox grant statements through the Worker's own store (`src/sandbox/store.ts`), run as the
 * app login: the binding, the retry, the membership and account rules, the scope and lifetime
 * checks, and the revocation entry an ended grant writes.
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
  store = identityStoreSandboxGrants(identity, authorityFixture.ports, 'development');
  subjects = identityStoreSubjects(identity, undefined, undefined, false, {
    sso: authorityFixture.sso,
  });
  importer = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_import')),
    undefined,
    undefined,
    false,
    {
      sso: authorityFixture.sso,
    }
  );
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
  authorityFixture.member(ACCOUNT, ORG, 'member');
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

function portsAtVersion(version: number): AuthorityPorts {
  return {
    orgs: async input => {
      const answer = await authorityFixture.orgs(input);
      return answer.outcome === 'ok' ? { ...answer, authority_version: version } : answer;
    },
    sso: authorityFixture.sso,
  };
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

describe('sandbox grant issue', () => {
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

describe('sandbox grant issue and mint', () => {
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

  it('audits one grant creation and every mint without logging opaque binding values', async () => {
    const binding = input({
      orgId: ORG,
      authorizationId: '界'.repeat(256),
    });
    const ref = (id: string) => `sha256:${createHash('sha256').update(id).digest('hex')}`;
    const issued = await store.issue(binding);
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    expect(await store.issue(binding)).toMatchObject({
      outcome: 'existing',
      grantId: issued.grantId,
    });
    const expectedMints = [];
    for (const scope of SCOPES) {
      const minted = await store.mint({ grantId: issued.grantId, scope });
      if (minted.outcome !== 'issued') throw new Error('expected issued');
      expectedMints.push({
        type: 'ai.kilo.uts.sandbox_token.issued',
        data: {
          outcome: 'success',
          actor: { kind: 'workload', id: 'cloud-agent-next' },
          attributes: {
            grantId: issued.grantId,
            org: ORG,
            tokenRefs: [minted.tokenId],
            scopes: [scope],
            audiences: [scope.split(':')[0]],
            expiresAt: minted.expiresAt,
          },
        },
      });
    }
    const { rows } = await owner.query<{ event: unknown }>(
      `SELECT event FROM uts.audit_events
       WHERE account_id = $1 AND event #>> '{data,attributes,grantId}' = $2 ORDER BY id`,
      [ACCOUNT, issued.grantId]
    );
    expect(rows.map(row => AuditEventSchema.parse(row.event))).toMatchObject([
      {
        type: 'ai.kilo.uts.sandbox_grant.created',
        data: {
          outcome: 'success',
          actor: { kind: 'workload', id: 'cloud-agent-next' },
          attributes: {
            grantId: issued.grantId,
            org: ORG,
            scopes: SCOPES,
            sessionRef: ref(binding.sessionId),
            authorizationRef: ref(binding.authorizationId),
            allocationRef: ref(binding.allocationId),
            expiresAt: issued.expiresAt,
          },
        },
      },
      ...expectedMints,
    ]);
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

  it.each(UTS_ORG_ROLES)('applies the attribution destination role policy to %s', async role => {
    const orgId = randomUUID();
    authorityFixture.member(ACCOUNT, orgId, role);
    const scope = 'ai-attribution:identity.read';
    const rule = utsScopeEntry(scope)?.subjects;
    if (rule?.kind !== 'org_member' || rule.roles === 'any')
      throw new Error('Expected restricted attribution roles');
    const grant = await store.issue(input({ orgId, scopes: [scope] }));
    expect(grant.outcome).toBe(rule.roles.includes(role) ? 'issued' : 'scope_denied');
  });

  it('denies credentials and export at issue and mint and reevaluates destination roles', async () => {
    const scopes = [
      'git-token-service:github-user-authorizations.disconnect',
      'user-data-export:exports.download',
    ];
    const orgId = randomUUID();
    authorityFixture.member(ACCOUNT, orgId, 'member');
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
    authorityFixture.member(ACCOUNT, orgId, 'billing_manager');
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
    const other = identityStoreSandboxGrants(
      new IdentityStore(await db.connect('uts_app_a')),
      authorityFixture.ports,
      'development'
    );
    const [first, retry] = await Promise.all([store.end(end), other.end(end)]);
    expect(first).toEqual([expect.objectContaining({ kind: 'sandbox_grant', id: issued.grantId })]);
    expect(retry).toEqual(first);
    const { rows } = await owner.query(
      "SELECT event_id FROM uts.audit_events WHERE event_type = 'ai.kilo.uts.grant.revoked' AND event #>> '{data,attributes,grantId}' = $1",
      [issued.grantId]
    );
    expect(rows).toHaveLength(1);
  });

  it('makes a mint wait for an explicit end that holds the grant row, then refuses it', async () => {
    const binding = input();
    const issued = await store.issue(binding);
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    const ender = await db.connect('uts_app_a');
    try {
      await ender.query('BEGIN');
      await ender.query(
        'SELECT 1 FROM uts.sandbox_grants WHERE sandbox_session_id = $1 FOR UPDATE',
        [binding.sessionId]
      );
      const other = identityStoreSandboxGrants(
        new IdentityStore(await db.connect('uts_app_a')),
        authorityFixture.ports,
        'development'
      );
      const minted = other.mint({ grantId: issued.grantId, scope: SCOPES[0] });
      await untilBlocked(1, minted);
      await ender.query(
        "UPDATE uts.sandbox_grants SET status = 'ended', ended_at = now() WHERE sandbox_session_id = $1",
        [binding.sessionId]
      );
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
      const retiring = identityStoreSandboxGrants(
        new IdentityStore(connection),
        authorityFixture.ports,
        'development'
      );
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
      const issuing = identityStoreSandboxGrants(
        new IdentityStore(connection),
        authorityFixture.ports,
        'development'
      );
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

  it('holds the shared subject lock while a mint waits for the grant row', async () => {
    const issued = await store.issue(input());
    if (issued.outcome !== 'issued') throw new Error('expected issued');
    const holder = await db.connect('uts_app_a');
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM uts.sandbox_grants WHERE id = $1 FOR UPDATE', [
        issued.grantId,
      ]);
      const minter = identityStoreSandboxGrants(
        new IdentityStore(await db.connect('uts_app_a')),
        authorityFixture.ports,
        'development'
      );
      const minted = minter.mint({ grantId: issued.grantId, scope: SCOPES[0] });
      await untilBlocked(1, minted);
      const { rows } = await owner.query<{ mode: string }>(
        `SELECT advisory.mode
         FROM pg_locks AS advisory
         WHERE advisory.locktype = 'advisory'
           AND advisory.granted
           AND advisory.pid = (
             SELECT waiting.pid FROM pg_locks AS waiting
             JOIN pg_stat_activity AS activity USING (pid)
             WHERE NOT waiting.granted AND activity.datname = current_database()
             LIMIT 1
           )`
      );
      expect(rows).toEqual([{ mode: 'ShareLock' }]);
      await holder.query('COMMIT');
      expect(await minted).toMatchObject({ outcome: 'issued' });
    } finally {
      await holder.end();
    }
  });

  it('fences a mint against a newer subject operation in the consolidated lookup', async () => {
    const accountId = `user-${randomBytes(6).toString('hex')}`;
    const orgId = randomUUID();
    await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
      accountId,
      `${accountId}@example.com`,
    ]);
    authorityFixture.member(accountId, orgId, 'member');
    const issuing = identityStoreSandboxGrants(
      new IdentityStore(await db.connect('uts_app_a')),
      portsAtVersion(1),
      'development'
    );
    const issued = await issuing.issue(input({ accountId, orgId }));
    if (issued.outcome !== 'issued') throw new Error(`expected issued, got ${issued.outcome}`);
    await owner.query(
      `INSERT INTO uts.subject_operations
         (operation_id, operation, target, source_version, feed_entries, created_at, expires_at)
       VALUES ($1, 'membership_sync', $2, 2, '[]'::jsonb, now(), now() + interval '7 days')`,
      [randomUUID(), accountId]
    );
    const stale = identityStoreSandboxGrants(
      new IdentityStore(await db.connect('uts_app_a')),
      portsAtVersion(1),
      'development'
    );
    await expect(stale.mint({ grantId: issued.grantId, scope: SCOPES[0] })).rejects.toMatchObject({
      sqlState: '40001',
    });
    const fresh = identityStoreSandboxGrants(
      new IdentityStore(await db.connect('uts_app_a')),
      portsAtVersion(2),
      'development'
    );
    expect(await fresh.mint({ grantId: issued.grantId, scope: SCOPES[0] })).toMatchObject({
      outcome: 'issued',
    });
  });

  // A Worker clock ahead of the store, within the 10-second bound, must not let the launch through.
});

describe('sandbox grants under organization SSO', () => {
  it('refuses issue and mint for an organization that requires SSO', async () => {
    const org = randomUUID();
    authorityFixture.member(ACCOUNT, org, 'member');
    const issued = await store.issue(input({ orgId: org }));
    if (issued.outcome !== 'issued') throw new Error(`expected issued, got ${issued.outcome}`);
    authorityFixture.policy(org, 'required');
    expect(await store.issue(input({ orgId: org }))).toEqual({ outcome: 'sso_required' });
    expect(await store.mint({ grantId: issued.grantId, scope: SCOPES[0] })).toEqual({
      outcome: 'sso_required',
    });
  });

  it('retries a mint whose pre-read missed the organization the grant names', async () => {
    const org = randomUUID();
    authorityFixture.member(ACCOUNT, org, 'member');
    const issued = await store.issue(input({ orgId: org }));
    if (issued.outcome !== 'issued') throw new Error(`expected issued, got ${issued.outcome}`);
    // The binding pre-read runs before the grant commits elsewhere: it finds no row, so the
    // store asks Web nothing and holds a null authority for an organization-bound grant.
    const identity = new IdentityStore(await db.connect('uts_app_b'));
    const racing = new Proxy(identity, {
      get(target, property) {
        if (property === 'drizzle') return async () => null;
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await expect(
      identityStoreSandboxGrants(racing, authorityFixture.ports, 'development').mint({
        grantId: issued.grantId,
        scope: SCOPES[0],
      })
    ).rejects.toMatchObject({ sqlState: '40001' });
  });
});
