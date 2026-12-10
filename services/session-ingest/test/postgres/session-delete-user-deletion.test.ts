import { inspect } from 'node:util';
import type * as DbClient from '@kilocode/db/client';
import {
  STS_ISSUERS,
  STS_SESSION_INGEST_ACCOUNT_ERASURE,
  STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE,
} from '@kilocode/sts-contracts';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
  WorkerEntrypoint: class WorkerEntrypoint {
    env: unknown;
    ctx: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return { ...actual, getWorkerDb: vi.fn() };
});

vi.mock('../../src/dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(() => ({ notifySessionEvent: async () => undefined })),
}));

// Local DO and R2 cleanup is a side-effect boundary of these routes; the
// Postgres state is what this suite verifies.
vi.mock('../../src/services/session-local-state', () => ({
  clearSessionLocalState: vi.fn(async () => undefined),
}));

import { createDrizzleClient, getWorkerDb } from '@kilocode/db/client';
import type { Env } from '../../src/env';
import { app } from '../../src/app';
import { serviceClaims, signToken, testSigner } from '../../src/sts-token.test-fixture';
import { api } from '../../src/routes/api';
import { clearSessionLocalState } from '../../src/services/session-local-state';
import { beforeEach as clearCounters } from 'vitest';

const owner = 'oauth/user-delete-audience-owner';
const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
const secondWorktreeId = 'worktree_22222222-2222-4222-8222-222222222222';
const rootSessionId = 'ses_rootrootrootrootrootroot01';
const scopedChildSessionId = 'ses_childchildchildchildchildc';
const unscopedFallbackChildSessionId = 'ses_childfallbackfallbackfallx';
const rootLeafSessionId = 'ses_leafleafleafleafleafleafle';
const rootCloudSessionId = 'workspace_11111111-1111-4111-8111-111111111111';

let client: ReturnType<typeof createDrizzleClient>;
let testSchema: string;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The user-deletion session delete tests require a local PostgreSQL database');
  }
  const schema = `erasure_${crypto.randomUUID().replaceAll('-', '')}`;
  client = createDrizzleClient({
    connectionString,
    poolConfig: { max: 3, options: `-c search_path=${schema}` },
    ssl: false,
  });
  await client.db.execute(sql`CREATE SCHEMA ${sql.identifier(schema)}`);
  testSchema = schema;
  vi.mocked(getWorkerDb).mockReturnValue(client.db);
  await client.db.execute(sql`
    CREATE TABLE user_deletion_requests (
      id uuid PRIMARY KEY,
      user_id text,
      status text NOT NULL,
      cloud_subject_resolution text NOT NULL
    );
    CREATE TABLE user_deletion_steps (
      request_id uuid NOT NULL,
      step_key text NOT NULL,
      status text NOT NULL,
      claim_token uuid,
      claimed_until timestamptz
    );
    CREATE TABLE cloud_agent_worktrees (
      version integer NOT NULL DEFAULT 1,
      worktree_id text PRIMARY KEY,
      kilo_user_id text NOT NULL,
      organization_id uuid,
      folder_id uuid,
      name text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deletion_started_at timestamptz,
      deletion_completed_at timestamptz,
      runtime_locations jsonb NOT NULL DEFAULT '[]'::jsonb,
      deletion_manifest jsonb,
      deletion_sole_root_session_id text,
      deleted_session_ids text[] NOT NULL DEFAULT '{}'::text[],
      closed_session_ids text[] NOT NULL DEFAULT '{}',
      tab_order text[] NOT NULL DEFAULT '{}',
      last_activity_at timestamptz,
      session_manifest jsonb NOT NULL DEFAULT '[]'::jsonb
    );
    CREATE TABLE cli_sessions_v2 (
      session_id text NOT NULL,
      kilo_user_id text NOT NULL,
      version integer NOT NULL DEFAULT 0,
      title text,
      public_id uuid,
      parent_session_id text,
      organization_id uuid,
      profile_id uuid,
      cloud_agent_session_id text,
      cloud_agent_session_scope_id text,
      cloud_agent_worktree_id text,
      ingest_scope_revision uuid,
      created_on_platform text NOT NULL DEFAULT 'unknown',
      git_url text,
      git_branch text,
      platform text,
      pr_url text,
      pr_number integer,
      pr_head_ref text,
      pr_head_sha text,
      pr_link_verified_at timestamptz,
      status text,
      status_updated_at timestamptz,
      status_transition_id text,
      last_activity_at timestamptz,
      total_cost_microdollars bigint,
      live_summary jsonb,
      briefing_excerpt jsonb,
      briefing_excerpt_scope_changed_at timestamptz,
      live_roster_fence uuid DEFAULT pg_catalog.gen_random_uuid(),
      live_roster_claim_incarnation text,
      live_roster_claim_fence uuid,
      live_roster_lease_expires_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (session_id, kilo_user_id)
    );
    CREATE TABLE shared_cloud_agent_sessions (
      kilo_user_id text NOT NULL,
      session_id text NOT NULL,
      revoked_at timestamptz
    );
  `);
});

afterAll(async () => {
  if (testSchema) await client.db.execute(sql`DROP SCHEMA ${sql.identifier(testSchema)} CASCADE`);
  if (client) await client.pool.end();
});

clearCounters(() => {
  vi.mocked(clearSessionLocalState).mockClear();
});

beforeEach(async () => {
  await client.db.execute(sql`
    TRUNCATE cli_sessions_v2, cloud_agent_worktrees, user_deletion_requests, user_deletion_steps, shared_cloud_agent_sessions
  `);
  await client.db.execute(sql`
    INSERT INTO cloud_agent_worktrees (worktree_id, kilo_user_id)
    VALUES (${worktreeId}, ${owner}), (${secondWorktreeId}, ${owner})
  `);
  await client.db.execute(sql`
    INSERT INTO cli_sessions_v2 (
      session_id, kilo_user_id, cloud_agent_session_id, cloud_agent_session_scope_id,
      cloud_agent_worktree_id, parent_session_id
    ) VALUES
      (${rootSessionId}, ${owner}, ${rootCloudSessionId}, NULL, ${worktreeId}, NULL),
      (${scopedChildSessionId}, ${owner}, NULL, ${rootCloudSessionId}, ${worktreeId}, ${rootSessionId}),
      (${unscopedFallbackChildSessionId}, ${owner}, NULL, ${rootCloudSessionId}, NULL, ${rootSessionId}),
      (${rootLeafSessionId}, ${owner}, NULL, NULL, ${secondWorktreeId}, NULL)
  `);
});

function makeApp() {
  const app = new Hono<{
    Bindings: Env;
    Variables: { user_id: string; deletionAudience?: boolean };
  }>();
  // Reproduces what kilo-jwt-auth sets for a user-deletion audience token.
  app.use('*', async (c, next) => {
    c.set('user_id', owner);
    c.set('deletionAudience', true);
    await next();
  });
  app.route('/api', api);
  return app;
}

function boundEnv(): Env {
  return { HYPERDRIVE: { connectionString: 'postgres://unused' } } as unknown as Env;
}

async function sessionIds(): Promise<string[]> {
  const result = await client.db.execute<{ session_id: string }>(sql`
    SELECT session_id FROM cli_sessions_v2
  `);
  return result.rows.map(row => row.session_id);
}

async function sessionCount(): Promise<number> {
  const result = await client.db.execute<{ n: string }>(sql`
    SELECT count(*)::text AS n FROM cli_sessions_v2
  `);
  return Number(result.rows[0]?.n ?? 0);
}

async function startWorktreeDeletion(sessionIds: string[]): Promise<void> {
  await client.db.execute(sql`
    UPDATE cloud_agent_worktrees
    SET deletion_started_at = now(),
        deletion_manifest = ${JSON.stringify({
          version: 1,
          sessions: sessionIds.map(sessionId => ({ sessionId, cloudAgentSessionId: null })),
        })}::jsonb
    WHERE worktree_id = ${worktreeId}
  `);
}

// Mirrors the worktree deletion's content stage, which removes the member rows,
// and its finalize stage, which keeps the start marker and completes the fence.
async function finishWorktreeDeletion(sessionIds: string[]): Promise<void> {
  const inList = sql.join(
    sessionIds.map(sessionId => sql`${sessionId}`),
    sql`, `
  );
  await client.db.execute(sql`
    DELETE FROM cli_sessions_v2
    WHERE kilo_user_id = ${owner} AND session_id IN (${inList})
  `);
  await client.db.execute(sql`
    UPDATE cloud_agent_worktrees
    SET deletion_completed_at = now(),
        deletion_manifest = NULL,
        deleted_session_ids = ARRAY[${inList}]::text[]
    WHERE worktree_id = ${worktreeId}
  `);
}

describe('DELETE /session/:sessionId with a user-deletion audience', () => {
  it('refuses leaf deletes while the worktree deletion runs', async () => {
    const app = makeApp();
    const env = boundEnv();
    await startWorktreeDeletion([
      rootSessionId,
      scopedChildSessionId,
      unscopedFallbackChildSessionId,
    ]);

    for (const sessionId of [rootSessionId, scopedChildSessionId, unscopedFallbackChildSessionId]) {
      const res = await app.request(`/api/session/${sessionId}`, { method: 'DELETE' }, env);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ success: false, error: 'worktree_deleting' });
    }

    expect(await sessionCount()).toBe(4);
    expect(await sessionIds()).toEqual(
      expect.arrayContaining([
        rootSessionId,
        scopedChildSessionId,
        unscopedFallbackChildSessionId,
        rootLeafSessionId,
      ])
    );
    expect(clearSessionLocalState).not.toHaveBeenCalled();
  });

  it('continues the account-deletion delete after the worktree deletion removes the rows', async () => {
    const app = makeApp();
    const env = boundEnv();
    const deletedDuringWorktreeDeletion = [
      rootSessionId,
      scopedChildSessionId,
      unscopedFallbackChildSessionId,
    ];
    await startWorktreeDeletion(deletedDuringWorktreeDeletion);

    const blocked = await app.request(`/api/session/${rootSessionId}`, { method: 'DELETE' }, env);
    expect(blocked.status).toBe(409);

    await finishWorktreeDeletion(deletedDuringWorktreeDeletion);

    const afterRoot = await app.request(`/api/session/${rootSessionId}`, { method: 'DELETE' }, env);
    expect(afterRoot.status).toBe(404);
    expect(await afterRoot.json()).toEqual({
      success: false,
      error: 'session_not_found',
      cleanup: 'done',
    });
    const afterChild = await app.request(
      `/api/session/${scopedChildSessionId}`,
      { method: 'DELETE' },
      env
    );
    expect(afterChild.status).toBe(404);
    expect(clearSessionLocalState).toHaveBeenCalledTimes(2);
    expect(await sessionIds()).toEqual([rootLeafSessionId]);
  });

  it('deletes a leaf whose worktree is not deleting and keeps its sibling in the manifest', async () => {
    const app = makeApp();
    const env = boundEnv();
    const siblingLeafSessionId = 'ses_44444444444444444444444444';
    await client.db.execute(sql`
      INSERT INTO cli_sessions_v2 (session_id, kilo_user_id, cloud_agent_worktree_id)
      VALUES (${siblingLeafSessionId}, ${owner}, ${secondWorktreeId})
    `);
    await client.db.execute(sql`
      UPDATE cloud_agent_worktrees
      SET session_manifest = ${JSON.stringify([
        {
          sessionId: rootLeafSessionId,
          cloudAgentSessionId: 'workspace_33333333-3333-4333-8333-333333333333',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          sessionId: siblingLeafSessionId,
          cloudAgentSessionId: 'workspace_44444444-4444-4444-8444-444444444444',
          createdAt: '2026-01-02T00:00:00.000Z',
        },
      ])}::jsonb
      WHERE worktree_id = ${secondWorktreeId}
    `);

    const res = await app.request(`/api/session/${rootLeafSessionId}`, { method: 'DELETE' }, env);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(await sessionCount()).toBe(4);
    expect(await sessionIds()).not.toContain(rootLeafSessionId);
    const [worktree] = (
      await client.db.execute<{ session_manifest: unknown }>(sql`
        SELECT session_manifest FROM cloud_agent_worktrees WHERE worktree_id = ${secondWorktreeId}
      `)
    ).rows;
    expect(worktree?.session_manifest).toEqual([
      {
        sessionId: siblingLeafSessionId,
        cloudAgentSessionId: 'workspace_44444444-4444-4444-8444-444444444444',
        createdAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    expect(clearSessionLocalState).toHaveBeenCalledTimes(1);
  });

  it('still clears local state when the owned row is already gone', async () => {
    await client.db.execute(sql`
      DELETE FROM cli_sessions_v2 WHERE session_id = ${rootLeafSessionId}
    `);
    const app = makeApp();

    const res = await app.request(
      `/api/session/${rootLeafSessionId}`,
      { method: 'DELETE' },
      boundEnv()
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      success: false,
      error: 'session_not_found',
      cleanup: 'done',
    });
    expect(clearSessionLocalState).toHaveBeenCalledTimes(1);
  });
});

it('authorizes only the claimed erasure subject and cleans up an absent owned leaf idempotently', async () => {
  const requestId = crypto.randomUUID();
  const claimToken = crypto.randomUUID();
  const foreignLeaf = 'ses_foreignleaf000000000000000';
  const otherOwner = 'oauth/other-erasure-owner';
  await client.db.execute(sql`
    INSERT INTO user_deletion_requests VALUES (${requestId}, ${owner}, 'in_progress', 'current_user');
  `);
  await client.db.execute(sql`
    INSERT INTO user_deletion_steps
    VALUES (${requestId}, 'cli_v2_sessions', 'running', ${claimToken}, now() + interval '1 minute')
  `);
  await client.db.execute(sql`
    INSERT INTO cli_sessions_v2 (session_id, kilo_user_id) VALUES (${foreignLeaf}, ${otherOwner})
  `);

  const signer = await testSigner();
  const issuer = STS_ISSUERS.production;
  const mint = async (scope: string, workload = 'web') =>
    signToken(
      signer,
      serviceClaims({
        issuer,
        workload,
        audience: STS_SESSION_INGEST_ACCOUNT_ERASURE.audience,
        scope,
      })
    );
  vi.stubGlobal('fetch', async (url: URL | string) => {
    expect(String(url)).toBe(`${issuer}/.well-known/jwks.json`);
    return Response.json(signer.jwks);
  });
  try {
    const token = await mint(STS_SESSION_INGEST_ACCOUNT_ERASURE.scope);
    const call = ({
      enabled = true,
      sessionId = rootLeafSessionId,
      claim = claimToken,
      bearer = token,
      extra = {},
    } = {}) =>
      app.request(
        '/internal/account-erasure/delete-leaf',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId, sessionId, claimToken: claim, ...extra }),
        },
        {
          ...boundEnv(),
          STS_ENVIRONMENT: 'production',
          SESSION_INGEST_ACCOUNT_ERASURE_ACCEPT: enabled ? 'sts-only' : undefined,
        }
      );
    expect((await call({ enabled: false })).status).toBe(404);
    expect(
      (await call({ bearer: await mint(STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE.scope) }))
        .status
    ).toBe(403);
    expect(
      (await call({ bearer: await mint(STS_SESSION_INGEST_ACCOUNT_ERASURE.scope, 'session-sync') }))
        .status
    ).toBe(403);
    expect((await call({ claim: crypto.randomUUID() })).status).toBe(403);
    expect((await call({ extra: { userId: otherOwner } })).status).toBe(400);
    expect((await call({ extra: { padding: 'x'.repeat(512) } })).status).toBe(413);
    expect((await call({ sessionId: foreignLeaf })).status).toBe(403);
    expect((await call({ sessionId: rootSessionId })).status).toBe(409);

    await client.db.execute(
      sql`UPDATE user_deletion_steps SET claimed_until = clock_timestamp() - interval '1 second'`
    );
    expect((await call()).status).toBe(403);
    expect((await call({ sessionId: 'ses_absent'.padEnd(30, '0') })).status).toBe(403);
    await client.db.execute(
      sql`UPDATE user_deletion_steps SET claimed_until = clock_timestamp() + interval '1 minute', status = 'retry_wait'`
    );
    expect((await call()).status).toBe(403);
    await client.db.execute(sql`UPDATE user_deletion_steps SET status = 'running'`);

    const lockHeld = Promise.withResolvers<number>();
    const replaceClaim = Promise.withResolvers<void>();
    const holder = client.db.transaction(async tx => {
      const {
        rows: [lock],
      } = await tx.execute<{ pid: number }>(sql`
        SELECT pg_backend_pid() AS pid FROM cli_sessions_v2 WHERE session_id = ${rootLeafSessionId} FOR UPDATE
      `);
      if (!lock) throw new Error('expected a locked test leaf');
      lockHeld.resolve(lock.pid);
      await replaceClaim.promise;
      await tx.execute(sql`UPDATE user_deletion_steps SET claim_token = ${crypto.randomUUID()}`);
    });
    const holderPid = await Promise.race([
      lockHeld.promise,
      holder.then(() => {
        throw new Error('test holder ended without a lock');
      }),
    ]);
    const waiting = call();
    let blocked = false;
    try {
      for (let attempt = 0; attempt < 2000 && !blocked; attempt += 1) {
        const { rows } = await client.db.execute(sql`
          SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND ${holderPid} = ANY(pg_blocking_pids(pid))
        `);
        blocked = rows.length > 0;
      }
    } finally {
      replaceClaim.resolve();
      await holder;
    }
    expect((await waiting).status).toBe(403);
    expect(blocked).toBe(true);
    await client.db.execute(sql`UPDATE user_deletion_steps SET claim_token = ${claimToken}`);

    expect(clearSessionLocalState).not.toHaveBeenCalled();
    expect(await sessionIds()).toEqual(expect.arrayContaining([rootLeafSessionId, foreignLeaf]));

    await client.db.execute(
      sql`ALTER TABLE user_deletion_steps RENAME COLUMN claim_token TO unavailable_claim_token`
    );
    const logs = (['error', 'warn', 'log', 'info', 'debug'] as const).map(level =>
      vi.spyOn(console, level).mockImplementation(() => undefined)
    );
    try {
      const unavailable = await call();
      expect(unavailable.status).toBe(503);
      const response = await unavailable.text();
      expect(response).not.toContain(claimToken);
      expect(JSON.parse(response)).toEqual({ error: 'session_erasure_unavailable' });
      const calls = logs.flatMap(log => log.mock.calls);
      expect(calls).toContainEqual(['session_erasure_unavailable']);
      expect(inspect(calls, { depth: null })).not.toContain(claimToken);
    } finally {
      logs.forEach(log => log.mockRestore());
      await client.db.execute(
        sql`ALTER TABLE user_deletion_steps RENAME COLUMN unavailable_claim_token TO claim_token`
      );
    }
    expect(clearSessionLocalState).not.toHaveBeenCalled();
    expect(await sessionIds()).toContain(rootLeafSessionId);

    expect((await call()).status).toBe(200);
    const replay = await call();
    expect(replay.status).toBe(404);
    expect(await replay.json()).toMatchObject({ cleanup: 'done' });
    expect(clearSessionLocalState).toHaveBeenCalledTimes(2);
    expect(clearSessionLocalState).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      owner,
      rootLeafSessionId
    );
    expect(clearSessionLocalState).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      owner,
      rootLeafSessionId
    );
    expect(await sessionIds()).toEqual(expect.arrayContaining([rootSessionId, foreignLeaf]));
    expect(await sessionIds()).not.toContain(rootLeafSessionId);
  } finally {
    vi.unstubAllGlobals();
  }
});
