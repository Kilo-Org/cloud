import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import {
  type RuntimeTokenInput,
  type RuntimeTokenStore,
  identityStoreRuntimeTokens,
} from '../../src/session-ingest-runtime/store';
import { TestDatabase, sqlStateOf } from './harness';

/**
 * The runtime Session Ingest parents (migration 0055): a parent kind registers and ends its lease
 * as the owner, and the app login mints only through `uts.mint_session_ingest_runtime_token`.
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
    const result = await mint(input(parent));
    if (result.outcome !== 'issued') throw new Error(`expected issued, got ${result.outcome}`);
    expect(result.accountId).toBe(parent.accountId);
    expect(result.lifetimeSeconds).toBe(300);
  });

  it('never outlives the parent', async () => {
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
    expect(result.lifetimeSeconds).toBeGreaterThan(80);
    expect(result.lifetimeSeconds).toBeLessThanOrEqual(90);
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

  it('removes expired parents in maintenance', async () => {
    const parent = await livePersonalParent();
    await owner.query(
      `UPDATE uts.session_ingest_runtime_parents
       SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'
       WHERE id = $1`,
      [parent.id]
    );
    const result = await app.query<{ kind: string; deleted: number }>(
      'SELECT kind, deleted FROM uts.maintain_session_ingest_runtime_parents()'
    );
    expect(result.rows[0].kind).toBe('session_ingest_runtime_parents');
    expect(result.rows[0].deleted).toBeGreaterThanOrEqual(1);
    expect(await mint(input(parent))).toEqual({ outcome: 'unknown_parent' });
  });
});
