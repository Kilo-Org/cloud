import { WorktreeGrantBindingSchema } from '@kilocode/worker-utils/worktree-runtime-grant';
import { WorkspaceParentBindingSchema } from '@kilocode/worker-utils/workspace-sidebar-grant';
import { expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { sidebarGrant, worktreeGrant } from '../../src/exchange/workspace-grant-store';
import { insertAccount, insertBrowserSession, randomHash, TestDatabase } from './harness';

type Arm = 'legacy' | 'drizzle';

async function capture(launchArm: Arm, stopArm: Arm) {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    const observer = await db.connectAsOwner();
    const a = await db.connect('uts_app_a');
    const b = await db.connect('uts_app_b');
    const account = await insertAccount(owner);
    const id = await insertBrowserSession(owner, account);
    const issuedAt = new Date();
    const kid = 'workspace-fixture';
    await owner.query(
      "UPDATE uts.browser_sessions SET handle_hash=$3, handle_issued_at=$2, handle_auth_time=$2, handle_amr='{oauth}' WHERE id=$1",
      [id, issuedAt, randomHash()]
    );
    const source = { id, issuedAt, kid };
    const destination = {
      grantId: crypto.randomUUID(),
      destinationSessionId: `workspace_${crypto.randomUUID()}` as const,
      destinationKiloSessionId: 'ses_destination',
      ownerId: account,
      organizationId: null,
    };
    const binding = WorktreeGrantBindingSchema.parse({
      ...destination,
      sourceSessionId: `workspace_${crypto.randomUUID()}`,
      sourceKiloSessionId: 'ses_source',
      worktreeId: `worktree_${crypto.randomUUID()}`,
      operationKey: crypto.randomUUID(),
      allocationId: 'allocation',
      payer: { type: 'personal', userId: account },
    });
    const parent = WorkspaceParentBindingSchema.parse({
      grantId: crypto.randomUUID(),
      authorizationId: crypto.randomUUID(),
      workspaceSessionId: destination.destinationSessionId,
      worktreeId: binding.worktreeId,
      ownerId: account,
      organizationId: null,
      deadline: Math.floor(issuedAt.getTime() / 1000) + 600,
    });
    const env = 'development';
    const storeA = new IdentityStore(a);
    const storeB = new IdentityStore(b);
    const legacyWorktree = async (action: string, client = a, value = binding) => {
      const result = await client.query<{
        browser_session_id: string;
        issued_at: number;
        deadline: number;
      }>('SELECT * FROM uts.worktree_runtime_grant($1, $2, $3, $4, $5, $6, $7)', [
        env,
        action,
        destination,
        value,
        source.id,
        source.issuedAt,
        source.kid,
      ]);
      return result.rows[0] ?? null;
    };
    const legacySidebar = async (action: string, client = a) => {
      const result = await client.query<{ deadline: number }>(
        'SELECT * FROM uts.workspace_sidebar_grant($1, $2, $3, $4, $5, $6)',
        [env, action, parent, source.id, source.issuedAt, source.kid]
      );
      return result.rows[0] ?? null;
    };
    const issue =
      launchArm === 'legacy'
        ? await legacyWorktree('issue')
        : await worktreeGrant(
            storeA,
            env,
            { action: 'issue', admission: 'fixture', binding },
            destination,
            source
          );
    expect(issue?.browser_session_id).toBe(id);
    expect(issue?.deadline).toBeGreaterThan(issue?.issued_at ?? Infinity);
    const registered =
      launchArm === 'legacy'
        ? await legacySidebar('register')
        : await sidebarGrant(
            storeA,
            env,
            { action: 'register', admission: 'fixture', parent },
            source
          );
    expect(registered?.deadline).toBeGreaterThan(Math.floor(issuedAt.getTime() / 1000));
    const wrong = { ...binding, operationKey: crypto.randomUUID() };
    expect(
      launchArm === 'legacy'
        ? await legacyWorktree('renew', a, wrong)
        : await worktreeGrant(storeA, env, { action: 'renew', binding: wrong }, destination, null)
    ).toBeNull();

    const [
      {
        rows: [{ pid: pa }],
      },
      {
        rows: [{ pid: pb }],
      },
    ] = await Promise.all(
      [a, b].map(client => client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
    );
    const blocked = async (pid: number) => {
      await expect
        .poll(
          async () => {
            const { rowCount } = await observer.query(
              "SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted AND locktype = 'advisory'",
              [pid]
            );
            return rowCount;
          },
          { timeout: 1000, interval: 10 }
        )
        .toBe(1);
    };
    await owner.query('BEGIN');
    await owner.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('worktree_runtime_grant:' || $1::uuid::text, 0))",
      [destination.grantId]
    );
    const stop =
      stopArm === 'legacy'
        ? legacyWorktree('revoke')
        : worktreeGrant(storeA, env, { action: 'revoke', binding }, destination, null);
    let renewal: Promise<unknown> | undefined;
    try {
      await blocked(pa);
      renewal =
        launchArm === 'legacy'
          ? legacyWorktree('renew', b)
          : worktreeGrant(storeB, env, { action: 'renew', binding }, destination, null);
      await blocked(pb);
    } finally {
      await owner.query('ROLLBACK');
    }
    expect(await stop).toBeNull();
    expect(await renewal).toBeNull();

    await owner.query('BEGIN');
    await owner.query('SELECT uts.lock_subject($1)', [account]);
    const sidebarStop =
      stopArm === 'legacy'
        ? legacySidebar('revoke')
        : sidebarGrant(storeA, env, { action: 'revoke', parent }, undefined);
    let derive: Promise<unknown> | undefined;
    try {
      await blocked(pa);
      derive =
        launchArm === 'legacy'
          ? legacySidebar('derive', b)
          : sidebarGrant(
              storeB,
              env,
              { action: 'derive', parent, operation: { type: 'list' } },
              undefined
            );
      await blocked(pb);
    } finally {
      await owner.query('ROLLBACK');
    }
    expect(await sidebarStop).toBeNull();
    expect(await derive).toBeNull();
    const retirement = await owner.query(
      `SELECT
      (SELECT count(*)::int FROM uts.worktree_runtime_grant_revocations WHERE id = $1) AS retired,
      (SELECT count(*)::int FROM uts.revocations WHERE kind = 'workflow_grant' AND subject_id = $1::uuid::text) AS feed,
      (SELECT ended_at IS NOT NULL FROM uts.workspace_sidebar_grants WHERE id = $2) AS ended`,
      [destination.grantId, parent.grantId]
    );
    const audit = await owner.query(
      `SELECT event->'data'->'attributes'->>'grantType' AS grant_type,
      event->'data'->'attributes'->>'action' AS action, event->'data'->'actor'->>'kind' AS actor
      FROM uts.audit_events WHERE account_id=$1 ORDER BY id`,
      [account]
    );
    expect(retirement.rows).toEqual([{ retired: 1, feed: 1, ended: true }]);
    expect(audit.rows).toEqual([
      { grant_type: 'worktree_runtime', action: 'issue', actor: 'user' },
      { grant_type: 'workspace_sidebar', action: 'register', actor: 'user' },
    ]);
    return { retirement: retirement.rows, audit: audit.rows };
  } finally {
    await db.drop();
  }
}

it('preserves workspace grant retirement, feed and audit under old, new and mixed writers', async () => {
  const legacy = await capture('legacy', 'legacy');
  expect(await capture('legacy', 'legacy')).toEqual(legacy);
  expect(await capture('drizzle', 'drizzle')).toEqual(legacy);
  expect(await capture('legacy', 'drizzle')).toEqual(legacy);
  expect(await capture('drizzle', 'legacy')).toEqual(legacy);
});
