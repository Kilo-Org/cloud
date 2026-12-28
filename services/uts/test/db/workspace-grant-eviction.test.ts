import { randomUUID } from 'node:crypto';
import { WorktreeGrantBindingSchema } from '@kilocode/worker-utils/worktree-runtime-grant';
import { WorkspaceParentBindingSchema } from '@kilocode/worker-utils/workspace-sidebar-grant';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMaintenance } from '../../src/audit/maintenance';
import { maintainRows } from '../../src/audit/outbox';
import { IdentityStore, withIdentityStore } from '../../src/db/client';
import { insertAccount, insertBrowserSession, TestDatabase } from './harness';

const CHECK_VIOLATION = '23514';

let db: TestDatabase;
let owner: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
});
afterAll(() => db.drop());

function withStore<Result>(work: (store: IdentityStore) => Promise<Result>): Promise<Result> {
  return withIdentityStore(db.url('uts_app_b'), { waitUntil: () => undefined }, work);
}

async function sqlStateOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
    return undefined;
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof error.code === 'string'
    ) {
      return error.code;
    }
    return undefined;
  }
}

async function insertWorktreeGrant(
  account: string,
  session: string,
  offset: string
): Promise<string> {
  const grantId = randomUUID();
  const destination = {
    grantId,
    destinationSessionId: `workspace_${randomUUID()}` as const,
    destinationKiloSessionId: 'ses_destination',
    ownerId: account,
    organizationId: null,
  };
  const binding = WorktreeGrantBindingSchema.parse({
    ...destination,
    sourceSessionId: `workspace_${randomUUID()}`,
    sourceKiloSessionId: 'ses_source',
    worktreeId: `worktree_${randomUUID()}`,
    operationKey: randomUUID(),
    allocationId: 'allocation',
    payer: { type: 'personal', userId: account },
  });
  await owner.query(
    `INSERT INTO uts.worktree_runtime_grants
       (id, account_id, browser_session_id, subject_issued_at, subject_kid, destination, binding, issued_at, deadline)
     VALUES ($1, $2, $3, now(), 'workspace-fixture', $4, $5, date_trunc('second', now()) - interval '25 hours', now() + $6::interval)`,
    [grantId, account, session, destination, binding, offset]
  );
  return grantId;
}

async function insertSidebarGrant(
  account: string,
  session: string,
  offset: string,
  options?: { ended?: boolean; parentDeadlineOffsetSeconds?: number }
): Promise<string> {
  const grantId = randomUUID();
  const authorizationId = randomUUID();
  const parentDeadlineOffsetSeconds = options?.parentDeadlineOffsetSeconds ?? 600;
  const parent = WorkspaceParentBindingSchema.parse({
    grantId,
    authorizationId,
    workspaceSessionId: `workspace_${randomUUID()}`,
    worktreeId: `worktree_${randomUUID()}`,
    ownerId: account,
    organizationId: null,
    deadline: Math.floor(Date.now() / 1000) + parentDeadlineOffsetSeconds,
  });
  await owner.query(
    `INSERT INTO uts.workspace_sidebar_grants
       (id, authorization_id, account_id, browser_session_id, subject_issued_at, subject_kid, parent_binding, expires_at, ended_at)
     VALUES ($1, $2, $3, $4, now(), 'workspace-fixture', $5, now() + $6::interval, $7)`,
    [grantId, authorizationId, account, session, parent, offset, options?.ended ? new Date() : null]
  );
  return grantId;
}

describe('workspace grant TTL eviction and live-delete guards', () => {
  it('blocks uts_app from deleting live grants, grants with live parent_binding.deadline, or backdating expires_at', async () => {
    const account = await insertAccount(owner);
    const session = await insertBrowserSession(owner, account);
    const liveWorktree = await insertWorktreeGrant(account, session, '10 minutes');
    const liveSidebar = await insertSidebarGrant(account, session, '10 minutes');
    const endedExpiredSessionLiveParent = await insertSidebarGrant(account, session, '-1 minute', {
      ended: true,
      parentDeadlineOffsetSeconds: 600,
    });
    const unendedExpiredSessionLiveParent = await insertSidebarGrant(
      account,
      session,
      '-1 minute',
      { parentDeadlineOffsetSeconds: 600 }
    );

    const app = await db.connect('uts_app_a');
    expect(
      await sqlStateOf(() =>
        app.query('DELETE FROM uts.worktree_runtime_grants WHERE id = $1', [liveWorktree])
      )
    ).toBe(CHECK_VIOLATION);
    expect(
      await sqlStateOf(() =>
        app.query('DELETE FROM uts.workspace_sidebar_grants WHERE id = $1', [liveSidebar])
      )
    ).toBe(CHECK_VIOLATION);
    expect(
      await sqlStateOf(() =>
        app.query('DELETE FROM uts.workspace_sidebar_grants WHERE id = $1', [
          endedExpiredSessionLiveParent,
        ])
      )
    ).toBe(CHECK_VIOLATION);
    expect(
      await sqlStateOf(() =>
        app.query('DELETE FROM uts.workspace_sidebar_grants WHERE id = $1', [
          unendedExpiredSessionLiveParent,
        ])
      )
    ).toBe(CHECK_VIOLATION);
    expect(
      await sqlStateOf(() =>
        app.query(
          "UPDATE uts.workspace_sidebar_grants SET expires_at = now() - interval '1 second' WHERE id = $1",
          [liveSidebar]
        )
      )
    ).toBe(CHECK_VIOLATION);
    expect(
      await sqlStateOf(() =>
        app.query(
          "UPDATE uts.workspace_sidebar_grants SET expires_at = now() + interval '1 millisecond' WHERE id = $1",
          [liveSidebar]
        )
      )
    ).toBe(CHECK_VIOLATION);
    expect(
      await sqlStateOf(() =>
        app.query(
          "UPDATE uts.workspace_sidebar_grants SET expires_at = now() + interval '30 days' WHERE id = $1",
          [liveSidebar]
        )
      )
    ).toBe(CHECK_VIOLATION);

    const expiredSession = await insertBrowserSession(owner, account);
    await owner.query(
      "UPDATE uts.browser_sessions SET created_at = now() - interval '3 days', expires_at = now() - interval '2 days', idle_expires_at = now() - interval '2 days' WHERE id = $1",
      [expiredSession]
    );
    const otherAccount = await insertAccount(owner);
    const otherSession = await insertBrowserSession(owner, otherAccount);
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.workspace_sidebar_grants SET browser_session_id = $1 WHERE id = $2', [
          expiredSession,
          liveSidebar,
        ])
      )
    ).toBe(CHECK_VIOLATION);
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.workspace_sidebar_grants SET browser_session_id = $1 WHERE id = $2', [
          otherSession,
          liveSidebar,
        ])
      )
    ).toBe(CHECK_VIOLATION);

    const remainingWorktree = await owner.query(
      'SELECT 1 FROM uts.worktree_runtime_grants WHERE id = $1',
      [liveWorktree]
    );
    const remainingSidebar = await owner.query(
      'SELECT id FROM uts.workspace_sidebar_grants WHERE id = ANY($1::uuid[])',
      [[liveSidebar, endedExpiredSessionLiveParent, unendedExpiredSessionLiveParent]]
    );
    expect(remainingWorktree.rowCount).toBe(1);
    expect(remainingSidebar.rowCount).toBe(3);
  });

  it('evicts fully expired workspace grants during runMaintenance while retaining live and live-parent grants', async () => {
    const account = await insertAccount(owner);
    const session = await insertBrowserSession(owner, account);
    const expiredWorktree = await insertWorktreeGrant(account, session, '-1 minute');
    const liveWorktree = await insertWorktreeGrant(account, session, '10 minutes');
    const fullyExpiredSidebar = await insertSidebarGrant(account, session, '-1 minute', {
      parentDeadlineOffsetSeconds: -60,
    });
    const endedFullyExpiredSidebar = await insertSidebarGrant(account, session, '-1 minute', {
      ended: true,
      parentDeadlineOffsetSeconds: -60,
    });
    const endedLiveParentSidebar = await insertSidebarGrant(account, session, '-1 minute', {
      ended: true,
      parentDeadlineOffsetSeconds: 600,
    });
    const unendedLiveParentSidebar = await insertSidebarGrant(account, session, '-1 minute', {
      parentDeadlineOffsetSeconds: 600,
    });
    const liveSidebar = await insertSidebarGrant(account, session, '10 minutes', {
      parentDeadlineOffsetSeconds: 600,
    });

    await withStore(store => runMaintenance(store));

    const worktreeRows = await owner.query<{ id: string }>(
      'SELECT id FROM uts.worktree_runtime_grants WHERE id = ANY($1::uuid[])',
      [[expiredWorktree, liveWorktree]]
    );
    const sidebarRows = await owner.query<{ id: string }>(
      'SELECT id FROM uts.workspace_sidebar_grants WHERE id = ANY($1::uuid[])',
      [
        [
          fullyExpiredSidebar,
          endedFullyExpiredSidebar,
          endedLiveParentSidebar,
          unendedLiveParentSidebar,
          liveSidebar,
        ],
      ]
    );
    const tombstones = await owner.query<{ id: string }>(
      'SELECT id FROM uts.workspace_sidebar_grant_revocations WHERE id = ANY($1::uuid[])',
      [[fullyExpiredSidebar, endedFullyExpiredSidebar]]
    );
    expect(worktreeRows.rows).toEqual([{ id: liveWorktree }]);
    expect(sidebarRows.rows.map(row => row.id).sort()).toEqual(
      [endedLiveParentSidebar, unendedLiveParentSidebar, liveSidebar].sort()
    );
    expect(tombstones.rows).toEqual([{ id: endedFullyExpiredSidebar }]);
  });

  it('deletes unlocked expired workspace grants and skips locked rows', async () => {
    await owner.query('DELETE FROM uts.worktree_runtime_grants WHERE deadline <= now()');
    await owner.query('DELETE FROM uts.workspace_sidebar_grants WHERE expires_at <= now()');

    const account = await insertAccount(owner);
    const session = await insertBrowserSession(owner, account);
    const lockedWorktree = await insertWorktreeGrant(account, session, '-1 minute');
    const eligibleWorktree = await insertWorktreeGrant(account, session, '-1 minute');
    const lockedSidebar = await insertSidebarGrant(account, session, '-1 minute', {
      parentDeadlineOffsetSeconds: -60,
    });
    const eligibleSidebar = await insertSidebarGrant(account, session, '-1 minute', {
      parentDeadlineOffsetSeconds: -60,
    });

    const app = await db.connect('uts_app_b');
    await owner.query('BEGIN');
    try {
      await owner.query('SELECT 1 FROM uts.worktree_runtime_grants WHERE id = $1 FOR UPDATE', [
        lockedWorktree,
      ]);
      await owner.query('SELECT 1 FROM uts.workspace_sidebar_grants WHERE id = $1 FOR UPDATE', [
        lockedSidebar,
      ]);
      const steps = await maintainRows(new IdentityStore(app), 'workspace_grants');
      expect(steps).toEqual([
        { kind: 'worktree_runtime_grants', deleted: 1 },
        { kind: 'workspace_sidebar_grants', deleted: 1 },
      ]);
      const worktreeRows = await owner.query<{ id: string }>(
        'SELECT id FROM uts.worktree_runtime_grants WHERE id = ANY($1::uuid[])',
        [[lockedWorktree, eligibleWorktree]]
      );
      const sidebarRows = await owner.query<{ id: string }>(
        'SELECT id FROM uts.workspace_sidebar_grants WHERE id = ANY($1::uuid[])',
        [[lockedSidebar, eligibleSidebar]]
      );
      expect(worktreeRows.rows).toEqual([{ id: lockedWorktree }]);
      expect(sidebarRows.rows).toEqual([{ id: lockedSidebar }]);
    } finally {
      await owner.query('ROLLBACK');
      await owner.query('DELETE FROM uts.worktree_runtime_grants WHERE id = ANY($1::uuid[])', [
        [lockedWorktree, eligibleWorktree],
      ]);
      await owner.query('DELETE FROM uts.workspace_sidebar_grants WHERE id = ANY($1::uuid[])', [
        [lockedSidebar, eligibleSidebar],
      ]);
    }
  });

  it('skips sidebar grants whose per-grant advisory lock is held without blocking the tombstone trigger', async () => {
    const account = await insertAccount(owner);
    const session = await insertBrowserSession(owner, account);
    const grantId = await insertSidebarGrant(account, session, '-1 minute', {
      ended: true,
      parentDeadlineOffsetSeconds: -60,
    });

    await owner.query('BEGIN');
    try {
      await owner.query(
        "SELECT pg_advisory_xact_lock_shared(hashtextextended('workspace_sidebar_grant:' || $1::uuid::text, 0))",
        [grantId]
      );
      const steps = await withStore(store => maintainRows(store, 'workspace_grants'));
      expect(steps).toEqual([
        { kind: 'worktree_runtime_grants', deleted: 0 },
        { kind: 'workspace_sidebar_grants', deleted: 0 },
      ]);
      const stillLive = await owner.query(
        `SELECT
          (SELECT count(*)::int FROM uts.workspace_sidebar_grants WHERE id = $1) AS grants,
          (SELECT count(*)::int FROM uts.workspace_sidebar_grant_revocations WHERE id = $1) AS tombstones`,
        [grantId]
      );
      expect(stillLive.rows).toEqual([{ grants: 1, tombstones: 0 }]);
    } finally {
      await owner.query('ROLLBACK');
    }

    const afterRelease = await withStore(store => maintainRows(store, 'workspace_grants'));
    expect(afterRelease).toEqual([
      { kind: 'worktree_runtime_grants', deleted: 0 },
      { kind: 'workspace_sidebar_grants', deleted: 1 },
    ]);
    const retired = await owner.query(
      `SELECT
        (SELECT count(*)::int FROM uts.workspace_sidebar_grants WHERE id = $1) AS grants,
        (SELECT count(*)::int FROM uts.workspace_sidebar_grant_revocations WHERE id = $1) AS tombstones`,
      [grantId]
    );
    expect(retired.rows).toEqual([{ grants: 0, tombstones: 1 }]);
  });

  it('allows browser_sessions ON DELETE CASCADE to remove live child workspace grants', async () => {
    const account = await insertAccount(owner);
    const session = await insertBrowserSession(owner, account);
    await owner.query(
      "UPDATE uts.browser_sessions SET created_at = now() - interval '3 days', expires_at = now() - interval '2 days', idle_expires_at = now() - interval '2 days' WHERE id = $1",
      [session]
    );
    const liveWorktree = await insertWorktreeGrant(account, session, '10 minutes');
    const liveSidebar = await insertSidebarGrant(account, session, '10 minutes');

    const app = await db.connect('uts_app_a');
    await app.query('DELETE FROM uts.browser_sessions WHERE id = $1', [session]);

    const remainingWorktree = await owner.query(
      'SELECT 1 FROM uts.worktree_runtime_grants WHERE id = $1',
      [liveWorktree]
    );
    const remainingSidebar = await owner.query(
      'SELECT 1 FROM uts.workspace_sidebar_grants WHERE id = $1',
      [liveSidebar]
    );
    expect(remainingWorktree.rowCount).toBe(0);
    expect(remainingSidebar.rowCount).toBe(0);
  });
});
