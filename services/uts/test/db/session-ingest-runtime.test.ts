import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import {
  type RuntimeTokenInput,
  type RuntimeTokenStore,
  identityStoreRuntimeTokens,
} from '../../src/session-ingest-runtime/store';
import { TestDatabase, sqlStateOf, waitForLockWaiters } from './harness';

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
  mint = identityStoreRuntimeTokens(new IdentityStore(app));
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
    await owner.query(
      `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
       VALUES ($1, $2, 'member', 1)`,
      [memberOf, id]
    );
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

async function register(parent: Parent): Promise<boolean> {
  const result = await owner.query<{ ok: boolean }>(
    `SELECT uts.register_session_ingest_runtime_parent($1, $2, 'development', $3, $4, $5,
       now() + make_interval(secs => $6)) AS ok`,
    [
      parent.kind ?? 'bot_lease',
      parent.id,
      parent.accountId,
      parent.orgId,
      parent.root,
      parent.expiresInSeconds ?? 3600,
    ]
  );
  return result.rows[0].ok;
}

async function livePersonalParent(): Promise<Parent> {
  const parent = {
    id: randomUUID(),
    accountId: await insertAccount(),
    orgId: null,
    root: rootSession(),
  };
  expect(await register(parent)).toBe(true);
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

describe('uts.register_session_ingest_runtime_parent', () => {
  it('accepts a replay of the same binding and refuses another binding for the id', async () => {
    const parent = await livePersonalParent();
    expect(await register(parent)).toBe(true);
    expect(await register({ ...parent, root: rootSession() })).toBe(false);
    expect(await register({ ...parent, orgId: ORG })).toBe(false);
    expect(await register({ ...parent, kind: 'worktree_runtime' })).toBe(false);
    expect(await register({ ...parent, accountId: await insertAccount() })).toBe(false);
    // The first binding still mints.
    expect((await mint(input(parent))).outcome).toBe('issued');
  });

  it('is the owner role only', async () => {
    const parent = { id: randomUUID(), accountId: await insertAccount(), root: rootSession() };
    expect(
      await sqlStateOf(() =>
        app.query(
          `SELECT uts.register_session_ingest_runtime_parent('bot_lease', $1, 'development', $2,
             NULL, $3, now() + interval '1 hour')`,
          [parent.id, parent.accountId, parent.root]
        )
      )
    ).toBe('42501');
    expect(
      await sqlStateOf(() =>
        app.query('SELECT uts.end_session_ingest_runtime_parent($1)', [parent.id])
      )
    ).toBe('42501');
  });
});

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

  it('answers an absolute expiry that never passes the parent expiry', async () => {
    const parent = {
      id: randomUUID(),
      accountId: await insertAccount(),
      orgId: null,
      root: rootSession(),
      expiresInSeconds: 90,
    };
    expect(await register(parent)).toBe(true);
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
    await owner.query('SELECT uts.end_session_ingest_runtime_parent($1)', [ended.id]);
    expect(await mint(input(ended))).toEqual({ outcome: 'parent_ended' });
    // An ended parent never registers again under the same id.
    expect(await register(ended)).toBe(false);

    const expired = await livePersonalParent();
    await owner.query(
      `UPDATE uts.session_ingest_runtime_parents
       SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'
       WHERE id = $1`,
      [expired.id]
    );
    expect(await mint(input(expired))).toEqual({ outcome: 'parent_ended' });
  });

  it('records the ended parent on the revocation feed once', async () => {
    const parent = await livePersonalParent();
    await owner.query('SELECT uts.end_session_ingest_runtime_parent($1)', [parent.id]);
    await owner.query('SELECT uts.end_session_ingest_runtime_parent($1)', [parent.id]);
    const rows = await owner.query<{ kind: string; ok: boolean }>(
      `SELECT kind::text, feed_expires_at >= now() + interval '1 hour' AS ok
       FROM uts.revocations WHERE subject_id = $1`,
      [parent.id]
    );
    expect(rows.rows).toEqual([{ kind: 'runtime_lease', ok: true }]);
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
    expect(await register(parent)).toBe(true);
    expect((await mint(input(parent))).outcome).toBe('issued');
    expect(await mint(input(parent, { orgId: null }))).toEqual({ outcome: 'binding_mismatch' });
    await owner.query(
      `UPDATE uts.org_memberships SET status = 'removed', removed_at = now()
       WHERE org_id = $1 AND account_id = $2`,
      [ORG, parent.accountId]
    );
    expect(await mint(input(parent))).toEqual({ outcome: 'membership_denied' });
  });

  it.each(['parent', 'membership', 'account'] as const)(
    'matches legacy when %s authority changes while a mint is waiting',
    async authority => {
      const parent = {
        id: randomUUID(),
        accountId: await insertAccount(ORG),
        orgId: ORG,
        root: rootSession(),
      };
      expect(await register(parent)).toBe(true);
      expect(
        await sqlStateOf(() =>
          app.query('UPDATE uts.session_ingest_runtime_parents SET id = id WHERE id = $1', [
            parent.id,
          ])
        )
      ).toBe('42501');
      const observer = await db.connectAsOwner();
      const legacy = await db.connect('uts_app_b');
      await owner.query('BEGIN');
      try {
        const {
          rows: [{ pid }],
        } = await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        if (authority === 'parent') {
          await owner.query('SELECT uts.end_session_ingest_runtime_parent($1)', [parent.id]);
        } else if (authority === 'membership') {
          await owner.query(
            `UPDATE uts.org_memberships SET status = 'removed', removed_at = now()
            WHERE org_id = $1 AND account_id = $2`,
            [ORG, parent.accountId]
          );
        } else {
          await owner.query(
            `UPDATE uts.accounts SET status = 'blocked', blocked_at = now()
            WHERE id = $1`,
            [parent.accountId]
          );
        }
        const request = input(parent);
        const results = Promise.all([
          mint(request),
          legacy.query<{ outcome: string }>(
            'SELECT outcome FROM uts.mint_session_ingest_runtime_token($1,$2,$3,$4,$5,$6)',
            [
              request.environment,
              request.workload,
              request.parentId,
              request.rootSessionId,
              request.orgId,
              request.maxLifetimeSeconds,
            ]
          ),
        ]);
        const settled = Promise.allSettled([results]);
        try {
          await waitForLockWaiters(observer, pid, 2);
          await owner.query('COMMIT');
        } finally {
          await owner.query('ROLLBACK');
          await settled;
        }
        const [current, old] = await results;
        const expected = {
          parent: 'parent_ended',
          membership: 'membership_denied',
          account: 'account_inactive',
        }[authority];
        expect(old.rows).toEqual([{ outcome: expected }]);
        expect(current).toEqual(old.rows[0]);
      } finally {
        await owner.query('ROLLBACK');
      }
    }
  );

  it('matches legacy outcomes and parent-capped expiry without persisting token state', async () => {
    const parent = {
      id: randomUUID(),
      accountId: await insertAccount(ORG),
      orgId: ORG,
      root: rootSession(),
      expiresInSeconds: 90,
    };
    expect(await register(parent)).toBe(true);
    const legacy = await db.connect('uts_app_b');
    const snapshotSql = `SELECT to_jsonb(p) AS parent, to_jsonb(a) AS account, to_jsonb(m) AS membership,
         (SELECT count(*)::int FROM uts.revocations WHERE subject_id IN (p.id::text, a.id)) AS feed_count,
         (SELECT count(*)::int FROM uts.audit_events WHERE account_id = a.id) AS audit_count
       FROM uts.session_ingest_runtime_parents p
       JOIN uts.accounts a ON a.id = p.account_id
       JOIN uts.org_memberships m ON m.account_id = a.id AND m.org_id = p.org_id
       WHERE p.id = $1`;
    const before = await owner.query(snapshotSql, [parent.id]);
    expect(before.rows).toHaveLength(1);
    for (const [request, expected] of [
      [input(parent), 'issued'],
      [input(parent, { workload: 'kilo-mcp' }), 'binding_mismatch'],
      [input(parent, { parentId: randomUUID() }), 'unknown_parent'],
    ] satisfies Array<[RuntimeTokenInput, string]>) {
      const {
        rows: [old],
      } = await legacy.query<{
        outcome: string;
        token_id: string | null;
        account_id: string | null;
        token_expires_at: Date | null;
      }>('SELECT * FROM uts.mint_session_ingest_runtime_token($1,$2,$3,$4,$5,$6)', [
        request.environment,
        request.workload,
        request.parentId,
        request.rootSessionId,
        request.orgId,
        request.maxLifetimeSeconds,
      ]);
      const current = await mint(request);
      expect(old.outcome).toBe(expected);
      expect(current.outcome).toBe(old.outcome);
      if (current.outcome === 'issued') {
        if (old.token_expires_at === null) throw new Error('Legacy mint returned no expiry');
        expect(current.tokenId).not.toBe(old.token_id);
        expect(current.accountId).toBe(old.account_id);
        expect(current.expiresAt).toBe(old.token_expires_at.getTime() / 1000);
      }
    }
    expect((await owner.query(snapshotSql, [parent.id])).rows).toEqual(before.rows);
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
    for (const rebound of [
      { root: rootSession() },
      { orgId: ORG },
      { accountId: await insertAccount() },
    ]) {
      expect(await register({ ...parent, ...rebound })).toBe(false);
    }
    expect(await mint(input(parent))).toEqual({ outcome: 'parent_ended' });
  });
});
