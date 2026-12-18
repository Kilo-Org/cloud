import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import {
  type RuntimeTokenInput,
  type RuntimeTokenStore,
  identityStoreRuntimeTokens,
} from '../../src/session-ingest-runtime/store';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { identityStoreSubjects } from '../../src/subjects/store';
import { TestDatabase, sqlStateOf, waitForLockWaiters } from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

/**
 * The owner registers and ends runtime parent leases. The app login independently authorizes
 * each mint against the live parent and membership.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let mint: RuntimeTokenStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  mint = identityStoreRuntimeTokens(new IdentityStore(app), authorityFixture.ports);
});
afterAll(() => db.drop());

const ORG = randomUUID();

function rootSession(): string {
  return `ses_${randomBytes(13).toString('hex')}`;
}

async function insertAccount(memberOf: string | null = null): Promise<string> {
  const id = `runtime-owner-${randomBytes(6).toString('hex')}`;
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    id,
    `${randomBytes(4).toString('hex')}@example.com`,
  ]);
  if (memberOf !== null) {
    authorityFixture.member(id, memberOf, 'member');
  }
  return id;
}

type Parent = {
  id: string;
  accountId: string;
  orgId: string | null;
  root: string;
  kind?: string;
  expiresInSeconds?: number;
};

/** The owner registers a parent row, as the store's caller does. */
async function insertParent(parent: Parent): Promise<void> {
  await owner.query(
    `INSERT INTO uts.session_ingest_runtime_parents
       (id, kind, environment, account_id, org_id, root_session_id, expires_at)
     VALUES ($2, $1, 'development', $3, $4, $5, now() + make_interval(secs => $6))
     ON CONFLICT (id) DO NOTHING`,
    [
      parent.kind ?? 'bot_lease',
      parent.id,
      parent.accountId,
      parent.orgId,
      parent.root,
      parent.expiresInSeconds ?? 3600,
    ]
  );
}

async function livePersonalParent(): Promise<Parent> {
  const parent = {
    id: randomUUID(),
    accountId: await insertAccount(),
    orgId: null,
    root: rootSession(),
  };
  await insertParent(parent);
  return parent;
}

function input(parent: Parent, overrides: Partial<RuntimeTokenInput> = {}): RuntimeTokenInput {
  return {
    environment: 'development',
    workload: 'cloud-agent-next',
    parentId: parent.id,
    rootSessionId: parent.root,
    orgId: parent.orgId,
    maxLifetimeSeconds: 300,
    ...overrides,
  };
}

describe('uts.mint_session_ingest_runtime_token', () => {
  it('issues a token bound to the parent, capped at the requested lifetime', async () => {
    const parent = await livePersonalParent();
    const before = Math.floor(Date.now() / 1000);
    const result = await mint(input(parent));
    if (result.outcome !== 'issued') throw new Error(`expected issued, got ${result.outcome}`);
    expect(result.accountId).toBe(parent.accountId);
    expect(result.expiresAt).toBeGreaterThanOrEqual(before + 299);
    expect(result.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 300);
  });

  it('audits each issued token by id, and each refusal, in the mint transaction', async () => {
    const parent = await livePersonalParent();
    const result = await mint(input(parent));
    if (result.outcome !== 'issued') throw new Error(`expected issued, got ${result.outcome}`);
    expect(await mint(input(parent, { rootSessionId: rootSession() }))).toEqual({
      outcome: 'binding_mismatch',
    });
    const { rows } = await owner.query<{ event_type: string; event: unknown }>(
      'SELECT event_type, event FROM uts.audit_events WHERE account_id = $1 ORDER BY id',
      [parent.accountId]
    );
    expect(rows).toMatchObject([
      {
        event_type: 'ai.kilo.uts.token.issued',
        event: {
          data: {
            outcome: 'success',
            actor: { kind: 'workload', id: 'cloud-agent-next' },
            attributes: {
              grantType: 'session_ingest_runtime',
              parentId: parent.id,
              tokenRefs: [result.tokenId],
            },
          },
        },
      },
      {
        event_type: 'ai.kilo.uts.token.denied',
        event: { data: { outcome: 'denied', outcomeDetail: 'binding_mismatch' } },
      },
    ]);
  });

  it('answers an absolute expiry that never passes the parent expiry', async () => {
    const parent = {
      id: randomUUID(),
      accountId: await insertAccount(),
      orgId: null,
      root: rootSession(),
      expiresInSeconds: 90,
    };
    await insertParent(parent);
    const result = await mint(input(parent));
    if (result.outcome !== 'issued') throw new Error(`expected issued, got ${result.outcome}`);
    const parentExpiry = await owner.query<{ epoch: number }>(
      `SELECT extract(epoch FROM expires_at)::float8 AS epoch
       FROM uts.session_ingest_runtime_parents WHERE id = $1`,
      [parent.id]
    );
    expect(result.expiresAt).toBeLessThanOrEqual(parentExpiry.rows[0].epoch);
    expect(result.expiresAt).toBeGreaterThan(parentExpiry.rows[0].epoch - 2);
  });

  it('refuses another root, organization, workload or environment', async () => {
    const parent = await livePersonalParent();
    for (const overrides of [
      { rootSessionId: rootSession() },
      { orgId: ORG },
      { workload: 'kilo-mcp' },
      { environment: 'production' as const },
    ]) {
      expect(await mint(input(parent, overrides))).toEqual({ outcome: 'binding_mismatch' });
    }
  });

  it('refuses an unknown, ended or expired parent', async () => {
    expect(
      await mint(input({ id: randomUUID(), accountId: 'x', orgId: null, root: rootSession() }))
    ).toEqual({
      outcome: 'unknown_parent',
    });

    const ended = await livePersonalParent();
    await owner.query(
      `UPDATE uts.session_ingest_runtime_parents SET ended_at = now()
       WHERE id = $1 AND ended_at IS NULL`,
      [ended.id]
    );
    expect(await mint(input(ended))).toEqual({ outcome: 'parent_ended' });

    const expired = await livePersonalParent();
    await owner.query(
      `UPDATE uts.session_ingest_runtime_parents
       SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'
       WHERE id = $1`,
      [expired.id]
    );
    expect(await mint(input(expired))).toEqual({ outcome: 'parent_ended' });
  });

  it('refuses a blocked or later revoked account', async () => {
    const blocked = await livePersonalParent();
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [blocked.accountId]
    );
    expect(await mint(input(blocked))).toEqual({ outcome: 'account_inactive' });

    const revoked = await livePersonalParent();
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
       VALUES ('subject', $1, now(), now() + interval '1 hour')`,
      [revoked.accountId]
    );
    expect(await mint(input(revoked))).toEqual({ outcome: 'account_inactive' });
  });

  it('mints for an organization parent only while the owner stays an active member', async () => {
    const parent = {
      id: randomUUID(),
      accountId: await insertAccount(ORG),
      orgId: ORG,
      root: rootSession(),
    };
    await insertParent(parent);
    expect((await mint(input(parent))).outcome).toBe('issued');
    expect(await mint(input(parent, { orgId: null }))).toEqual({ outcome: 'binding_mismatch' });
    authorityFixture.removeMember(parent.accountId, ORG);
    expect(await mint(input(parent))).toEqual({ outcome: 'membership_denied' });
  });

  it.each(['parent', 'account'] as const)(
    'answers %s authority that changes under a queued mint',
    async authority => {
      const parent = {
        id: randomUUID(),
        accountId: await insertAccount(ORG),
        orgId: ORG,
        root: rootSession(),
      };
      await insertParent(parent);
      expect(
        await sqlStateOf(() =>
          app.query('UPDATE uts.session_ingest_runtime_parents SET id = id WHERE id = $1', [
            parent.id,
          ])
        )
      ).toBe('42501');
      const observer = await db.connectAsOwner();
      await owner.query('BEGIN');
      try {
        const {
          rows: [{ pid }],
        } = await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        if (authority === 'parent') {
          await owner.query(
            `UPDATE uts.session_ingest_runtime_parents SET ended_at = now()
             WHERE id = $1 AND ended_at IS NULL`,
            [parent.id]
          );
        } else {
          await owner.query(
            `UPDATE uts.accounts SET status = 'blocked', blocked_at = now()
            WHERE id = $1`,
            [parent.accountId]
          );
        }
        // The mint waits for the uncommitted change, then answers against the committed state.
        const request = input(parent);
        const current = mint(request);
        await waitForLockWaiters(observer, pid, 1);
        await owner.query('COMMIT');
        const expected = {
          parent: 'parent_ended',
          account: 'account_inactive',
        }[authority];
        expect(await current).toEqual({ outcome: expected });
      } finally {
        await owner.query('ROLLBACK');
      }
    }
  );

  it('takes the shared subject lock before the account row, so a membership removal serializes without a deadlock', async () => {
    const parent = {
      id: randomUUID(),
      accountId: await insertAccount(ORG),
      orgId: ORG,
      root: rootSession(),
    };
    await insertParent(parent);
    const observer = await db.connectAsOwner();
    await owner.query('BEGIN');
    try {
      const {
        rows: [{ pid }],
      } = await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      // A membership removal in progress: exclusive subject lock first, account row next.
      await owner.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || $1::text, 0))`,
        [parent.accountId]
      );
      const current = mint(input(parent));
      await waitForLockWaiters(observer, pid, 1);
      // The removal's next step must not wait on the queued mint: the mint holds no
      // account lock while it waits for the subject lock.
      await owner.query('SELECT status FROM uts.accounts WHERE id = $1 FOR UPDATE', [
        parent.accountId,
      ]);
      await owner.query('COMMIT');
      expect((await current).outcome).toBe('issued');
    } finally {
      await owner.query('ROLLBACK');
    }
  });

  it('refuses a mint queued behind a real membership removal that ends its parent', async () => {
    const parent = {
      id: randomUUID(),
      accountId: await insertAccount(ORG),
      orgId: ORG,
      root: rootSession(),
    };
    await insertParent(parent);
    // The removal runs on its own app connection: a single client cannot interleave the
    // two concurrent transactions.
    const subjects = identityStoreSubjects(
      new IdentityStore(await db.connect('uts_app_a')),
      undefined,
      undefined,
      false,
      { sso: authorityFixture.sso }
    );
    const observer = await db.connectAsOwner();
    await owner.query('BEGIN');
    try {
      const {
        rows: [{ pid }],
      } = await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      // Hold the exclusive subject lock so both the removal and the mint queue behind it,
      // the removal first: its prefetch-free path takes the exclusive lock before any
      // other statement, while the mint prefetches live membership off-transaction and
      // then waits for the shared lock inside its transaction.
      await owner.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || $1::text, 0))`,
        [parent.accountId]
      );
      const removal = subjects.syncMembershipRemoval({
        environment: 'development',
        workload: 'web',
        request: {
          operation_id: randomUUID(),
          subject: parent.accountId,
          actor: 'user:owner-1',
          source_version: 7,
          org_id: ORG,
          change: 'removed',
          notify: [],
        },
      });
      await waitForLockWaiters(observer, pid, 1);
      const current = mint(input(parent));
      await waitForLockWaiters(observer, pid, 2);
      await owner.query('COMMIT');
      // No deadlock: the removal commits first (it queued first and holds the exclusive
      // lock while it ends the parent), then the queued mint re-reads the parent under
      // the shared lock and is refused instead of issued for the removed member. The
      // authority fixture still reports the membership live, so only the ended parent
      // can refuse it.
      const removalResult = await removal;
      if (removalResult.outcome !== 'applied')
        throw new Error(`expected applied, got ${removalResult.outcome}`);
      expect(await current).toEqual({ outcome: 'parent_ended' });
      const {
        rows: [ended],
      } = await owner.query<{ ended_at: string | null }>(
        'SELECT ended_at FROM uts.session_ingest_runtime_parents WHERE id = $1',
        [parent.id]
      );
      expect(ended.ended_at).not.toBeNull();
      expect(removalResult.feedEntries).toContainEqual(
        expect.objectContaining({ kind: 'runtime_lease', id: parent.id, revokedBefore: null })
      );
      const { rows: leaseRevocations } = await owner.query<{
        kind: string;
        subject_id: string;
        revoked_before: string | null;
        window_ok: boolean;
      }>(
        `SELECT kind, subject_id, revoked_before,
                feed_expires_at >= revoked_at + interval '19 minutes'
                  AND feed_expires_at <= revoked_at + interval '21 minutes' AS window_ok
           FROM uts.revocations
           WHERE kind = 'runtime_lease' AND subject_id = $1`,
        [parent.id]
      );
      expect(leaseRevocations).toEqual([
        { kind: 'runtime_lease', subject_id: parent.id, revoked_before: null, window_ok: true },
      ]);
    } finally {
      await owner.query('ROLLBACK');
    }
  });

  it('denies a required-SSO organization without calling the SSO port', async () => {
    const orgId = randomUUID();
    const accountId = await insertAccount();
    authorityFixture.policy(orgId, 'required').member(accountId, orgId, 'member');
    const parent = { id: randomUUID(), accountId, orgId, root: rootSession() };
    await insertParent(parent);
    let ssoCalls = 0;
    const ports: AuthorityPorts = {
      orgs: authorityFixture.orgs,
      sso: async () => {
        ssoCalls++;
        return { outcome: 'retry' };
      },
    };
    const store = identityStoreRuntimeTokens(
      new IdentityStore(await db.connect('uts_app_a')),
      ports
    );
    expect(await store(input(parent))).toEqual({ outcome: 'membership_denied' });
    expect(ssoCalls).toBe(0);
  });

  it('fences a versioned membership behind a newer subject operation', async () => {
    const orgId = randomUUID();
    const accountId = await insertAccount();
    authorityFixture.organization(orgId).policy(orgId, 'off').member(accountId, orgId, 'member');
    const parent = { id: randomUUID(), accountId, orgId, root: rootSession() };
    await insertParent(parent);
    const version = 41;
    const ports: AuthorityPorts = {
      orgs: async request => {
        const answer = await authorityFixture.orgs(request);
        return answer.outcome === 'ok' ? { ...answer, authority_version: version } : answer;
      },
      sso: authorityFixture.sso,
    };
    await owner.query(
      `INSERT INTO uts.subject_operations
         (operation_id, operation, target, source_version, feed_entries, created_at, expires_at)
       VALUES ($1, 'membership_sync', $2, $3, '[]'::jsonb, now(), now() + interval '7 days')`,
      [randomUUID(), accountId, version + 1]
    );
    const store = identityStoreRuntimeTokens(
      new IdentityStore(await db.connect('uts_app_a')),
      ports
    );
    await expect(store(input(parent))).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
  });

  it('refuses a prepared authority hold retryable and mints once it aborts', async () => {
    const parent = await livePersonalParent();
    await owner.query(
      `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
         batch_digest, state, saved_status)
       VALUES ($1, $2, 0, 1, decode(repeat('03', 32), 'hex'), 'prepared', 'active')`,
      [randomUUID(), parent.accountId]
    );
    await expect(mint(input(parent))).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    await owner.query(
      `UPDATE uts.authority_holds
       SET state = 'aborted', resolved_at = now()
       WHERE subject = $1`,
      [parent.accountId]
    );
    expect((await mint(input(parent))).outcome).toBe('issued');
  });

  it('validates the requested lifetime before touching the database', async () => {
    await expect(
      mint(
        input(
          { id: randomUUID(), accountId: 'x', orgId: null, root: rootSession() },
          { maxLifetimeSeconds: 0 }
        )
      )
    ).rejects.toMatchObject({
      failure: 'permanent',
      sqlState: '22023',
    });
    await expect(
      mint(
        input(
          { id: randomUUID(), accountId: 'x', orgId: null, root: rootSession() },
          { maxLifetimeSeconds: 301 }
        )
      )
    ).rejects.toMatchObject({
      failure: 'permanent',
      sqlState: '22023',
    });
  });

  it('keeps an expired parent as the tombstone of its id', async () => {
    const parent = await livePersonalParent();
    await owner.query(
      `UPDATE uts.session_ingest_runtime_parents
       SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'
       WHERE id = $1`,
      [parent.id]
    );
    expect(await mint(input(parent))).toEqual({ outcome: 'parent_ended' });
    await insertParent({ ...parent, root: rootSession(), accountId: await insertAccount() });
    const kept = await owner.query<{ root_session_id: string; account_id: string }>(
      'SELECT root_session_id, account_id FROM uts.session_ingest_runtime_parents WHERE id = $1',
      [parent.id]
    );
    expect(kept.rows).toEqual([{ root_session_id: parent.root, account_id: parent.accountId }]);
    expect(await mint(input(parent))).toEqual({ outcome: 'parent_ended' });
  });
});
