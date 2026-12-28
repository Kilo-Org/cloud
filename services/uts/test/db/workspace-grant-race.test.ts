import { WorktreeGrantBindingSchema } from '@kilocode/worker-utils/worktree-runtime-grant';
import { WorkspaceParentBindingSchema } from '@kilocode/worker-utils/workspace-sidebar-grant';
import type pg from 'pg';
import { expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import {
  revokeWorktreeGrant,
  sidebarGrant,
  worktreeGrant,
} from '../../src/exchange/workspace-grant-store';
import { insertAccount, insertBrowserSession, randomHash, TestDatabase } from './harness';

const environment = 'development';

type CapturedQuery = { text: string; values: readonly unknown[] };

/** Records each statement the client sends so a test can assert the SQL a store builds. */
function captureQueries(client: pg.Client): CapturedQuery[] {
  const captured: CapturedQuery[] = [];
  const original = client.query.bind(client) as (...args: unknown[]) => unknown;
  const query = (...args: unknown[]) => {
    const [first, second] = args;
    if (typeof first === 'string') {
      captured.push({ text: first, values: Array.isArray(second) ? second : [] });
    } else if (first !== null && typeof first === 'object') {
      const config = first as { text?: unknown; values?: unknown };
      if (typeof config.text === 'string') {
        captured.push({
          text: config.text,
          values: Array.isArray(second)
            ? second
            : Array.isArray(config.values)
              ? config.values
              : [],
        });
      }
    }
    return original(...args);
  };
  client.query = query as typeof client.query;
  return captured;
}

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
    expect(
      await sidebarGrant(storeA, environment, { action: 'status', parent }, undefined, null)
    ).toEqual({ allowed: true });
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
    // Revoke and derive both take the subject lock shared and serialize on the per-grant lock,
    // so hold that lock to queue the revoke ahead of the derive deterministically.
    await owner.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('workspace_sidebar_grant:' || $1::uuid::text, 0))",
      [parent.grantId]
    );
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
      (SELECT ended_at IS NOT NULL FROM uts.workspace_sidebar_grants WHERE id = $2) AS ended,
      (SELECT count(*)::int FROM uts.workspace_sidebar_grant_revocations WHERE id = $2) AS tombstoned`,
      [destination.grantId, parent.grantId]
    );
    const audit = await owner.query(
      `SELECT event->'data'->'attributes'->>'grantType' AS grant_type,
      event->'data'->'attributes'->>'action' AS action, event->'data'->'actor'->>'kind' AS actor
      FROM uts.audit_events WHERE account_id=$1 ORDER BY id`,
      [account]
    );
    expect(retirement.rows).toEqual([{ retired: 1, feed: 1, ended: true, tombstoned: 1 }]);
    expect(
      await sidebarGrant(storeA, environment, { action: 'status', parent }, undefined, null)
    ).toEqual({ allowed: false });
    expect(audit.rows).toEqual([
      { grant_type: 'worktree_runtime', action: 'issue', actor: 'user' },
      { grant_type: 'workspace_sidebar', action: 'register', actor: 'user' },
    ]);
  } finally {
    await db.drop();
  }
}, 30_000);

it('B4-39: a revoke before register tombstones the sidebar grant, and a mismatched revoke leaves the live row untouched', async () => {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    const store = new IdentityStore(await db.connect('uts_app_a'));
    const account = await insertAccount(owner);
    const id = await insertBrowserSession(owner, account);
    const issuedAt = new Date();
    const kid = 'workspace-fixture';
    await owner.query(
      "UPDATE uts.browser_sessions SET handle_hash=$3, handle_issued_at=$2, handle_auth_time=$2, handle_amr='{oauth}' WHERE id=$1",
      [id, issuedAt, randomHash()]
    );
    const source = { id, issuedAt, kid };
    const parent = WorkspaceParentBindingSchema.parse({
      grantId: crypto.randomUUID(),
      authorizationId: crypto.randomUUID(),
      workspaceSessionId: `workspace_${crypto.randomUUID()}`,
      worktreeId: `worktree_${crypto.randomUUID()}`,
      ownerId: account,
      organizationId: null,
      deadline: Math.floor(issuedAt.getTime() / 1000) + 600,
    });
    const counts = async (grantId: string) =>
      (
        await owner.query(
          `SELECT
            (SELECT count(*)::int FROM uts.workspace_sidebar_grant_revocations WHERE id = $1) AS tombstones,
            (SELECT count(*)::int FROM uts.workspace_sidebar_grants WHERE id = $1) AS grants,
            (SELECT ended_at IS NOT NULL FROM uts.workspace_sidebar_grants WHERE id = $1) AS ended`,
          [grantId]
        )
      ).rows[0];
    // A revoke that arrives before any register writes the tombstone.
    expect(
      await sidebarGrant(store, environment, { action: 'revoke', parent }, undefined, null)
    ).toBeNull();
    expect(await counts(parent.grantId)).toEqual({ tombstones: 1, grants: 0, ended: null });
    // The retired id can never be registered afterwards.
    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'register', admission: 'fixture', parent },
        source,
        null
      )
    ).toBeNull();
    expect(await counts(parent.grantId)).toEqual({ tombstones: 1, grants: 0, ended: null });
    // A mismatched revoke leaves a live row untouched and writes no tombstone.
    const liveParent = WorkspaceParentBindingSchema.parse({
      ...parent,
      grantId: crypto.randomUUID(),
      authorizationId: crypto.randomUUID(),
    });
    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'register', admission: 'fixture', parent: liveParent },
        source,
        null
      )
    ).not.toBeNull();
    const wrongParent = WorkspaceParentBindingSchema.parse({
      ...liveParent,
      authorizationId: crypto.randomUUID(),
    });
    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'revoke', parent: wrongParent },
        undefined,
        null
      )
    ).toBeNull();
    expect(await counts(liveParent.grantId)).toEqual({ tombstones: 0, grants: 1, ended: false });
    // The matching revoke ends the live row and records its durable tombstone.
    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'revoke', parent: liveParent },
        undefined,
        null
      )
    ).toBeNull();
    expect(await counts(liveParent.grantId)).toEqual({ tombstones: 1, grants: 1, ended: true });
  } finally {
    await db.drop();
  }
}, 30_000);

it('X-c2c8271a1d: refuses a sidebar verify proof issued before the parent renewal', async () => {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    const store = new IdentityStore(await db.connect('uts_app_a'));
    const account = await insertAccount(owner);
    const id = await insertBrowserSession(owner, account);
    const issuedAt = new Date(Date.now() - 60_000);
    const kid = 'workspace-fixture';
    await owner.query(
      "UPDATE uts.browser_sessions SET handle_hash=$3, handle_issued_at=$2, handle_auth_time=$2, handle_amr='{oauth}' WHERE id=$1",
      [id, issuedAt, randomHash()]
    );
    const source = { id, issuedAt, kid };
    const parent = WorkspaceParentBindingSchema.parse({
      grantId: crypto.randomUUID(),
      authorizationId: crypto.randomUUID(),
      ownerId: account,
      organizationId: null,
      workspaceSessionId: `workspace_${crypto.randomUUID()}`,
      worktreeId: `worktree_${crypto.randomUUID()}`,
      deadline: Math.floor(Date.now() / 1000) + 3600,
    });
    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'register', admission: 'fixture', parent },
        source,
        null
      )
    ).not.toBeNull();
    const renewedAt = Math.floor(issuedAt.getTime() / 1000);
    const verify = (proofIssuedAt: number) =>
      sidebarGrant(
        store,
        environment,
        { action: 'verify', parent, operation: { type: 'list' }, proof: 'fixture-proof' },
        undefined,
        null,
        kid,
        proofIssuedAt
      );
    // A proof from before the live parent renewal is refused even while unexpired…
    expect(await verify(renewedAt - 60)).toBeNull();
    // …and a proof at or after the renewal verifies.
    expect(await verify(renewedAt)).not.toBeNull();
    expect(await verify(renewedAt + 60)).not.toBeNull();
  } finally {
    await db.drop();
  }
}, 30_000);

it('folds the subject and proof revoked-key checks into one predicate on sidebar verify', async () => {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_a');
    const captured = captureQueries(app);
    const store = new IdentityStore(app);
    const account = await insertAccount(owner);
    const id = await insertBrowserSession(owner, account);
    const issuedAt = new Date(Date.now() - 60_000);
    const subjectKid = 'workspace-subject-kid';
    const proofKid = 'workspace-proof-kid';
    await owner.query(
      "UPDATE uts.browser_sessions SET handle_hash=$3, handle_issued_at=$2, handle_auth_time=$2, handle_amr='{oauth}' WHERE id=$1",
      [id, issuedAt, randomHash()]
    );
    const source = { id, issuedAt, kid: subjectKid };
    const parent = WorkspaceParentBindingSchema.parse({
      grantId: crypto.randomUUID(),
      authorizationId: crypto.randomUUID(),
      workspaceSessionId: `workspace_${crypto.randomUUID()}`,
      worktreeId: `worktree_${crypto.randomUUID()}`,
      ownerId: account,
      organizationId: null,
      deadline: Math.floor(issuedAt.getTime() / 1000) + 600,
    });
    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'register', admission: 'fixture', parent },
        source,
        null
      )
    ).not.toBeNull();
    const proofIssuedAt = Math.floor(issuedAt.getTime() / 1000) + 30;
    const verify = (kid: string) => {
      captured.length = 0;
      return sidebarGrant(
        store,
        environment,
        { action: 'verify', parent, operation: { type: 'list' }, proof: 'fixture-proof' },
        undefined,
        null,
        kid,
        proofIssuedAt
      );
    };
    const revokedKeyProbe = /from\s+(?:"uts"\.)?"?runtime_delegation_revoked_keys"?/g;
    const deadlineQuery = () => {
      const query = captured.find(entry => entry.text.includes('runtime_delegation_revoked_keys'));
      expect(query).toBeDefined();
      return query!;
    };
    for (const kid of [subjectKid, proofKid]) {
      expect(await verify(kid)).not.toBeNull();
      const query = deadlineQuery();
      expect(query.text.match(revokedKeyProbe)).toHaveLength(1);
      if (kid === proofKid) expect(query.values).toContain(proofKid);
    }
    // Revoking the proof key alone refuses the verify while the subject key remains live.
    await owner.query('INSERT INTO uts.runtime_delegation_revoked_keys (kid) VALUES ($1)', [
      proofKid,
    ]);
    expect(await verify(proofKid)).toBeNull();
  } finally {
    await db.drop();
  }
}, 30_000);

it('reports an expired but unrevoked sidebar grant as not allowed', async () => {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    const store = new IdentityStore(await db.connect('uts_app_a'));
    const account = await insertAccount(owner);
    const id = await insertBrowserSession(owner, account);
    const issuedAt = new Date();
    const kid = 'workspace-fixture';
    await owner.query(
      "UPDATE uts.browser_sessions SET handle_hash=$3, handle_issued_at=$2, handle_auth_time=$2, handle_amr='{oauth}' WHERE id=$1",
      [id, issuedAt, randomHash()]
    );
    const source = { id, issuedAt, kid };
    const parent = WorkspaceParentBindingSchema.parse({
      grantId: crypto.randomUUID(),
      authorizationId: crypto.randomUUID(),
      workspaceSessionId: `workspace_${crypto.randomUUID()}`,
      worktreeId: `worktree_${crypto.randomUUID()}`,
      ownerId: account,
      organizationId: null,
      deadline: Math.floor(issuedAt.getTime() / 1000) + 600,
    });
    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'register', admission: 'fixture', parent },
        source,
        null
      )
    ).not.toBeNull();
    expect(
      await sidebarGrant(store, environment, { action: 'status', parent }, undefined, null)
    ).toEqual({ allowed: true });

    // The grant's deadline passes; nothing revokes it.
    await owner.query(
      "UPDATE uts.workspace_sidebar_grants SET expires_at = now() - interval '1 second' WHERE id = $1",
      [parent.grantId]
    );
    expect(
      await sidebarGrant(store, environment, { action: 'status', parent }, undefined, null)
    ).toEqual({ allowed: false });
    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'derive', parent, operation: { type: 'list' } },
        undefined,
        null
      )
    ).toBeNull();
    const [row] = (
      await owner.query<{ ended: boolean; expired: boolean }>(
        `SELECT ended_at IS NULL AS ended, expires_at <= now() AS expired
         FROM uts.workspace_sidebar_grants WHERE id = $1`,
        [parent.grantId]
      )
    ).rows;
    expect(row).toEqual({ ended: true, expired: true });
  } finally {
    await db.drop();
  }
}, 30_000);
