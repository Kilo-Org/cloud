import { WorktreeGrantBindingSchema } from '@kilocode/worker-utils/worktree-runtime-grant';
import { WorkspaceParentBindingSchema } from '@kilocode/worker-utils/workspace-sidebar-grant';
import { expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import {
  revokeWorktreeGrant,
  sidebarGrant,
  worktreeGrant,
} from '../../src/exchange/workspace-grant-store';
import { insertAccount, insertBrowserSession, randomHash, TestDatabase } from './harness';

const environment = 'development';

it('serializes workspace retirement against renewal and derivation on two connections', async () => {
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
    const storeA = new IdentityStore(a);
    const storeB = new IdentityStore(b);

    const issue = await worktreeGrant(
      storeA,
      environment,
      { action: 'issue', admission: 'fixture', binding },
      destination,
      source,
      null
    );
    expect(issue?.browser_session_id).toBe(id);
    expect(issue?.deadline).toBeGreaterThan(issue?.issued_at ?? Infinity);
    const registered = await sidebarGrant(
      storeA,
      environment,
      { action: 'register', admission: 'fixture', parent },
      source,
      null
    );
    expect(registered?.deadline).toBeGreaterThan(Math.floor(issuedAt.getTime() / 1000));
    const wrong = { ...binding, operationKey: crypto.randomUUID() };
    expect(
      await worktreeGrant(
        storeA,
        environment,
        { action: 'renew', binding: wrong },
        destination,
        null,
        null
      )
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
    const blocked = (pid: number) =>
      expect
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
    await owner.query('BEGIN');
    await owner.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('worktree_runtime_grant:' || $1::uuid::text, 0))",
      [destination.grantId]
    );
    const stop = revokeWorktreeGrant(storeA, binding);
    let renewal: Promise<unknown> | undefined;
    try {
      await blocked(pa);
      renewal = worktreeGrant(
        storeB,
        environment,
        { action: 'renew', binding },
        destination,
        null,
        null
      );
      await blocked(pb);
    } finally {
      await owner.query('ROLLBACK');
    }
    // The revoke answers the entry its tombstone wrote, for the route to publish before its 204.
    expect(await stop).toMatchObject([{ kind: 'workflow_grant', id: destination.grantId }]);
    expect(await renewal).toBeNull();

    await owner.query('BEGIN');
    await owner.query('SELECT uts.lock_subject($1)', [account]);
    const sidebarStop = sidebarGrant(
      storeA,
      environment,
      { action: 'revoke', parent },
      undefined,
      null
    );
    let derive: Promise<unknown> | undefined;
    try {
      await blocked(pa);
      derive = sidebarGrant(
        storeB,
        environment,
        { action: 'derive', parent, operation: { type: 'list' } },
        undefined,
        null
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
  } finally {
    await db.drop();
  }
}, 30_000);
