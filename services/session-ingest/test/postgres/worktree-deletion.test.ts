import type * as DbClient from '@kilocode/db/client';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: ExecutionContext,
      readonly env: Env
    ) {}
  },
}));
vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return { ...actual, getWorkerDb: vi.fn() };
});
import type * as WorkerUtils from '@kilocode/worker-utils';

const membership = vi.hoisted(() => ({ allowed: true }));
vi.mock('@kilocode/worker-utils', async importOriginal => {
  const actual = await importOriginal<typeof WorkerUtils>();
  return { ...actual, hasOrganizationAccess: async () => membership.allowed };
});

vi.mock('../../src/dos/SessionIngestDO', () => ({ getSessionIngestDO: vi.fn() }));
vi.mock('../../src/dos/SessionAccessCacheDO', () => ({ getSessionAccessCacheDO: vi.fn() }));
vi.mock('../../src/dos/UserConnectionDO', () => ({ getUserConnectionDO: vi.fn() }));

import { createDrizzleClient, getWorkerDb } from '@kilocode/db/client';
import {
  recordCloudAgentWorktreeCleanupSchema,
  retireCloudAgentWorktreeIfSoleMemberSchema,
  WORKTREE_MEMBERSHIP_CHANGED,
  WORKTREE_RUNTIME_HISTORY_UNAVAILABLE,
  WORKTREE_UNREGISTERED_CHILD_SESSIONS,
  type CloudAgentWorktreeDeletionParams,
} from '@kilocode/session-ingest-contracts';
import { getSessionIngestDO } from '../../src/dos/SessionIngestDO';
import { getSessionAccessCacheDO } from '../../src/dos/SessionAccessCacheDO';
import { getUserConnectionDO } from '../../src/dos/UserConnectionDO';
import type { Env } from '../../src/env';
import { SessionIngestRPC } from '../../src/session-ingest-rpc';
import {
  beginWorktreeDeletion,
  completeWorktreeDeletion,
  recordWorktreeCleanup,
  retireWorktreeIfSoleMember,
  WORKTREE_ACCESS_DENIED,
} from '../../src/services/worktree-deletion';

const userId = 'oauth/worktree-delete-owner';
const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
const rootSessionId = 'ses_11111111111111111111111111';
const rootCloudSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const registeredChildId = 'ses_22222222222222222222222222';
const omittedChildId = 'ses_33333333333333333333333333';
const params = { worktreeId, kiloUserId: userId } satisfies CloudAgentWorktreeDeletionParams;
const env = { HYPERDRIVE: { connectionString: 'postgres://unused' } } as Env;
let client: ReturnType<typeof createDrizzleClient>;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The worktree deletion tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  vi.mocked(getWorkerDb).mockReturnValue(client.db);
  await client.db.execute(sql`
    CREATE TEMP TABLE cloud_agent_worktrees (
      version integer NOT NULL DEFAULT 1,
      worktree_id text PRIMARY KEY,
      kilo_user_id text NOT NULL,
      organization_id uuid,
      folder_id uuid,
      parent_worktree_id text,
      base_branch text,
      base_sha text,
      git_url text,
      git_branch text,
      sidebar_position text,
      name text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deletion_started_at timestamptz,
      deletion_completed_at timestamptz,
      runtime_locations jsonb NOT NULL DEFAULT '[]'::jsonb,
      deletion_manifest jsonb,
      deletion_sole_root_session_id text,
      deleted_session_ids text[] NOT NULL DEFAULT '{}',
      closed_session_ids text[] NOT NULL DEFAULT '{}',
      tab_order text[] NOT NULL DEFAULT '{}',
      last_activity_at timestamptz,
      session_manifest jsonb NOT NULL DEFAULT '[]'::jsonb
    );
    CREATE TEMP TABLE cli_sessions_v2 (
      session_id text NOT NULL,
      kilo_user_id text NOT NULL,
      organization_id uuid,
      parent_session_id text,
      cloud_agent_session_id text,
      cloud_agent_session_scope_id text,
      cloud_agent_worktree_id text,
      git_url text,
      git_branch text,
      created_on_platform text,
      PRIMARY KEY (session_id, kilo_user_id),
      CONSTRAINT cli_sessions_v2_parent_session_id_kilo_user_id_fk
        FOREIGN KEY (parent_session_id, kilo_user_id)
        REFERENCES pg_temp.cli_sessions_v2 (session_id, kilo_user_id)
        ON DELETE RESTRICT
    );
    CREATE INDEX "IDX_cli_sessions_v2_parent_session_id_kilo_user_id"
      ON pg_temp.cli_sessions_v2 (parent_session_id, kilo_user_id)
  `);
});

afterAll(async () => {
  if (client) await client.pool.end();
});

beforeEach(async () => {
  vi.clearAllMocks();
  await client.db.execute(sql`
    TRUNCATE pg_temp.cli_sessions_v2, pg_temp.cloud_agent_worktrees
  `);
  await client.db.execute(sql`
    INSERT INTO pg_temp.cloud_agent_worktrees (worktree_id, kilo_user_id)
    VALUES (${worktreeId}, ${userId})
  `);
  await client.db.execute(sql`
    INSERT INTO pg_temp.cli_sessions_v2 (
      session_id, kilo_user_id, parent_session_id, cloud_agent_session_id,
      cloud_agent_session_scope_id, cloud_agent_worktree_id
    ) VALUES
      (${rootSessionId}, ${userId}, NULL, ${rootCloudSessionId}, NULL, ${worktreeId}),
      (${registeredChildId}, ${userId}, ${rootSessionId}, NULL, ${rootCloudSessionId}, ${worktreeId})
  `);
});

async function readState() {
  const sessions = await client.db.execute(sql`
    SELECT * FROM pg_temp.cli_sessions_v2 ORDER BY session_id
  `);
  const worktrees = await client.db.execute(sql`
    SELECT * FROM pg_temp.cloud_agent_worktrees ORDER BY worktree_id
  `);
  return { sessions: sessions.rows, worktrees: worktrees.rows };
}

describe('worktree deletion PostgreSQL membership boundary', () => {
  it.each([
    { parent: 'root', parentSessionId: rootSessionId },
    { parent: 'registered descendant', parentSessionId: registeredChildId },
  ])('rejects an omitted child of $parent until it is removed', async ({ parentSessionId }) => {
    await client.db.execute(sql`
      INSERT INTO pg_temp.cli_sessions_v2 (
        session_id, kilo_user_id, parent_session_id, cloud_agent_session_scope_id,
        cloud_agent_worktree_id
      ) VALUES (${omittedChildId}, ${userId}, ${parentSessionId}, ${rootCloudSessionId}, NULL)
    `);
    const before = await readState();

    await expect(
      client.db.transaction(tx =>
        tx.execute(sql`
          DELETE FROM pg_temp.cli_sessions_v2
          WHERE kilo_user_id = ${userId} AND cloud_agent_worktree_id = ${worktreeId}
        `)
      )
    ).rejects.toMatchObject({
      cause: {
        // PostgreSQL 18 separates RESTRICT from the earlier foreign-key error.
        code: expect.stringMatching(/^(23001|23503)$/),
        constraint: 'cli_sessions_v2_parent_session_id_kilo_user_id_fk',
      },
    });
    await expect(beginWorktreeDeletion(env, params)).rejects.toThrow(
      WORKTREE_UNREGISTERED_CHILD_SESSIONS
    );
    expect(await readState()).toEqual(before);
    expect(getSessionIngestDO).not.toHaveBeenCalled();
    expect(getSessionAccessCacheDO).not.toHaveBeenCalled();
    expect(getUserConnectionDO).not.toHaveBeenCalled();

    await client.db.execute(sql`
      DELETE FROM pg_temp.cli_sessions_v2
      WHERE session_id = ${omittedChildId} AND kilo_user_id = ${userId}
    `);
    await expect(beginWorktreeDeletion(env, params)).resolves.toEqual({
      completed: false,
      manifest: {
        version: 1,
        sessions: [
          { sessionId: rootSessionId, cloudAgentSessionId: rootCloudSessionId },
          { sessionId: registeredChildId, cloudAgentSessionId: null },
        ],
      },
      runtimeLocations: [],
    });
  });

  it('refuses unresolved legacy history through the RPC without starting deletion', async () => {
    await client.db.execute(sql`
      UPDATE pg_temp.cli_sessions_v2
      SET cloud_agent_session_id = CASE WHEN session_id = ${rootSessionId} THEN 'agent_legacy_session' END,
          cloud_agent_session_scope_id = CASE WHEN session_id = ${registeredChildId} THEN 'agent_legacy_session' END
    `);
    const before = await readState();
    const rpc = new SessionIngestRPC(
      { props: { caller: 'cloud-agent-next' } } as ExecutionContext,
      env
    );
    await expect(rpc.beginCloudAgentWorktreeDeletion(params)).rejects.toThrow(
      WORKTREE_RUNTIME_HISTORY_UNAVAILABLE
    );
    await expect(rpc.inspectCloudAgentWorktreeDeletion(params)).rejects.toThrow(
      WORKTREE_RUNTIME_HISTORY_UNAVAILABLE
    );
    expect(await readState()).toEqual(before);
  });

  it('revalidates mixed-worktree locations against locked members before starting the journal', async () => {
    await client.db.execute(sql`
      INSERT INTO pg_temp.cli_sessions_v2 (
        session_id, kilo_user_id, cloud_agent_session_id, cloud_agent_worktree_id
      ) VALUES (${omittedChildId}, ${userId}, 'agent_legacy_session', ${worktreeId})
    `);
    const before = await readState();
    const rpc = new SessionIngestRPC(
      { props: { caller: 'cloud-agent-next' } } as ExecutionContext,
      env
    );
    const location = { sandboxId: 'mixed-sandbox', provider: 'cloudflare' as const };
    await expect(rpc.beginCloudAgentWorktreeDeletion(params)).rejects.toThrow(
      WORKTREE_RUNTIME_HISTORY_UNAVAILABLE
    );
    await expect(rpc.inspectCloudAgentWorktreeDeletion(params)).resolves.toMatchObject({
      runtimeLocations: [],
    });
    await expect(
      rpc.beginCloudAgentWorktreeDeletion({
        ...params,
        inspectedRuntimeLocations: [
          { sessionId: omittedChildId, cloudAgentSessionId: rootCloudSessionId, location },
        ],
      })
    ).rejects.toThrow(WORKTREE_RUNTIME_HISTORY_UNAVAILABLE);
    expect(await readState()).toEqual(before);

    await expect(
      rpc.beginCloudAgentWorktreeDeletion({
        ...params,
        inspectedRuntimeLocations: [
          { sessionId: rootSessionId, cloudAgentSessionId: rootCloudSessionId, location },
        ],
      })
    ).resolves.toMatchObject({ runtimeLocations: [location] });
    expect((await readState()).worktrees).toMatchObject([
      { deletion_started_at: expect.any(String), runtime_locations: [location] },
    ]);
  });

  it('journals and completes deletion for a legacy root and its registered descendant', async () => {
    const legacyId = 'agent_legacy_session';
    await client.db.execute(sql`
      UPDATE pg_temp.cli_sessions_v2 SET cloud_agent_session_id = ${legacyId}
      WHERE session_id = ${rootSessionId};
    `);
    await client.db.execute(sql`
      UPDATE pg_temp.cli_sessions_v2 SET cloud_agent_session_scope_id = ${legacyId}
      WHERE session_id = ${registeredChildId};
    `);
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET runtime_locations = '[{"sandboxId":"legacy-sandbox","provider":"cloudflare"}]'::jsonb
      WHERE worktree_id = ${worktreeId}
    `);
    vi.mocked(getSessionIngestDO).mockReturnValue({ clearForWorktree: vi.fn() } as never);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({ deleteSession: vi.fn() } as never);
    vi.mocked(getUserConnectionDO).mockReturnValue({
      clearSession: vi.fn(),
      notifySessionEvent: vi.fn(),
    } as never);

    await expect(
      retireWorktreeIfSoleMember(
        env,
        retireCloudAgentWorktreeIfSoleMemberSchema.parse({
          ...params,
          cloudAgentSessionId: legacyId,
        })
      )
    ).resolves.toEqual({ kind: 'exclusive' });
    await expect(
      recordWorktreeCleanup(
        env,
        recordCloudAgentWorktreeCleanupSchema.parse({
          ...params,
          childSessions: [
            {
              sessionId: registeredChildId,
              parentSessionId: rootSessionId,
              cloudAgentSessionId: legacyId,
            },
          ],
        })
      )
    ).resolves.toMatchObject({
      completed: false,
      manifest: {
        sessions: [
          { sessionId: rootSessionId, cloudAgentSessionId: legacyId },
          { sessionId: registeredChildId, cloudAgentSessionId: null },
        ],
      },
    });
    await expect(completeWorktreeDeletion(env, params)).resolves.toEqual({
      success: true,
      deletedSessionIds: [rootSessionId, registeredChildId],
    });
    const { sessions, worktrees } = await readState();
    expect(sessions).toEqual([]);
    expect(worktrees).toMatchObject([
      { deletion_completed_at: expect.any(String), deletion_manifest: null },
    ]);
  });

  it('keeps the sole root on the completed tombstone and refuses a mismatched scoped replay', async () => {
    vi.mocked(getSessionIngestDO).mockReturnValue({
      clearForWorktree: vi.fn(async () => undefined),
    } as never);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      deleteSession: vi.fn(async () => undefined),
    } as never);
    vi.mocked(getUserConnectionDO).mockReturnValue({
      clearSession: vi.fn(async () => undefined),
      notifySessionEvent: vi.fn(async () => undefined),
    } as never);

    const sole = { ...params, onlyIfSoleSessionId: rootSessionId };
    const scoped = { ...sole, requireSoleRootProof: true };
    await expect(beginWorktreeDeletion(env, sole)).resolves.toMatchObject({ completed: false });
    await expect(completeWorktreeDeletion(env, params)).resolves.toEqual({
      success: true,
      deletedSessionIds: [rootSessionId, registeredChildId],
    });

    const completed = await client.db.execute(sql`
      SELECT deletion_completed_at, deletion_manifest, deletion_sole_root_session_id
      FROM pg_temp.cloud_agent_worktrees WHERE worktree_id = ${worktreeId}
    `);
    const [row] = completed.rows as {
      deletion_completed_at: string | null;
      deletion_manifest: unknown;
      deletion_sole_root_session_id: string | null;
    }[];
    expect(row.deletion_completed_at).not.toBeNull();
    expect(row.deletion_manifest).toBeNull();
    expect(row.deletion_sole_root_session_id).toBe(rootSessionId);

    await expect(beginWorktreeDeletion(env, scoped)).resolves.toMatchObject({
      completed: true,
      manifest: {
        version: 1,
        sessions: [
          { sessionId: rootSessionId, cloudAgentSessionId: null },
          { sessionId: registeredChildId, cloudAgentSessionId: null },
        ],
      },
    });
    await expect(
      beginWorktreeDeletion(env, {
        ...sole,
        onlyIfSoleSessionId: registeredChildId,
        requireSoleRootProof: true,
      })
    ).rejects.toThrow(WORKTREE_MEMBERSHIP_CHANGED);
    await expect(beginWorktreeDeletion(env, sole)).resolves.toMatchObject({ completed: true });
    await expect(beginWorktreeDeletion(env, params)).resolves.toMatchObject({ completed: true });

    // A pre-migration tombstone stores no root: the legacy retry keeps its
    // old replay, while the scoped replay refuses because it cannot prove the
    // same sole root.
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET deletion_sole_root_session_id = NULL
      WHERE worktree_id = ${worktreeId}
    `);
    await expect(beginWorktreeDeletion(env, sole)).resolves.toMatchObject({ completed: true });
    await expect(beginWorktreeDeletion(env, scoped)).rejects.toThrow(WORKTREE_MEMBERSHIP_CHANGED);
  });

  it('deletes a workspace whose only chat exists in the manifest', async () => {
    const manifestOnlyId = 'ses_44444444444444444444444444';
    const manifestOnlyCloud = 'workspace_44444444-4444-4444-8444-444444444444';
    await client.db.execute(sql`DELETE FROM pg_temp.cli_sessions_v2`);
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET session_manifest = ${JSON.stringify([
        {
          sessionId: manifestOnlyId,
          cloudAgentSessionId: manifestOnlyCloud,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ])}::jsonb
      WHERE worktree_id = ${worktreeId}
    `);

    await expect(beginWorktreeDeletion(env, params)).resolves.toMatchObject({
      completed: false,
      manifest: {
        version: 1,
        sessions: [{ sessionId: manifestOnlyId, cloudAgentSessionId: manifestOnlyCloud }],
      },
    });
    await expect(completeWorktreeDeletion(env, params)).resolves.toEqual({
      success: true,
      deletedSessionIds: [manifestOnlyId],
    });

    const completed = await client.db.execute(sql`
      SELECT deletion_completed_at, session_manifest
      FROM pg_temp.cloud_agent_worktrees WHERE worktree_id = ${worktreeId}
    `);
    const [row] = completed.rows as {
      deletion_completed_at: string | null;
      session_manifest: unknown;
    }[];
    expect(row.deletion_completed_at).not.toBeNull();
    expect(row.session_manifest).toEqual([]);
  });
});

function sessionSyncWrapper() {
  const calls: { url: string; body: unknown }[] = [];
  const envWithSync = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
    STS: {
      mintTokens: async () => ({
        status: 'ok' as const,
        tokens: [
          {
            status: 'issued' as const,
            audience: 'session-sync',
            scope: 'session-sync:hosted-lifecycle.write',
            token: 'sts-token',
            jti: 'jti',
            expiresAt: Math.floor(Date.now() / 1000) + 600,
          },
        ],
      }),
    },
    SESSION_SYNC: {
      fetch: async (input: RequestInfo, init?: RequestInit) => {
        calls.push({
          url: input instanceof Request ? input.url : String(input),
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        });
        return new Response(
          JSON.stringify({
            session: {
              sessionID: rootSessionId,
              tenant: { type: 'user', id: userId },
              creatorID: userId,
              producerEpoch: 2,
              hostedAllocationID: null,
              sourceID: null,
              retentionPolicy: 'hosted_explicit',
              cloudAgentSessionId: rootCloudSessionId,
              createdOnPlatform: null,
              title: null,
              deleted: true,
              deletedAt: 1,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    },
  } as unknown as Env;
  return { envWithSync, calls };
}

describe('worktree deletion journal continuation after membership ends', () => {
  const organizationId = '33333333-3333-4333-8333-333333333333';
  const organizationParams = {
    ...params,
    organizationId,
  } satisfies CloudAgentWorktreeDeletionParams;

  function stubDoCalls() {
    vi.mocked(getSessionIngestDO).mockReturnValue({
      clearForWorktree: vi.fn(async () => undefined),
    } as never);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      deleteSession: vi.fn(async () => undefined),
    } as never);
    vi.mocked(getUserConnectionDO).mockReturnValue({
      clearSession: vi.fn(async () => undefined),
      notifySessionEvent: vi.fn(async () => undefined),
    } as never);
  }

  beforeEach(async () => {
    membership.allowed = true;
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET organization_id = ${organizationId}
      WHERE worktree_id = ${worktreeId}
    `);
    await client.db.execute(sql`
      UPDATE pg_temp.cli_sessions_v2 SET organization_id = ${organizationId}
      WHERE kilo_user_id = ${userId}
    `);
  });

  it('tombstones a started journal after membership ends but refuses a new deletion', async () => {
    stubDoCalls();
    const { envWithSync, calls } = sessionSyncWrapper();

    await expect(beginWorktreeDeletion(envWithSync, organizationParams)).resolves.toMatchObject({
      completed: false,
    });
    // Membership ends between initiation and the continuation.
    membership.allowed = false;

    await expect(completeWorktreeDeletion(envWithSync, organizationParams)).resolves.toEqual({
      success: true,
      deletedSessionIds: [rootSessionId, registeredChildId],
    });
    const [row] = (
      await client.db.execute<{ deletion_completed_at: string | null }>(sql`
        SELECT deletion_completed_at FROM pg_temp.cloud_agent_worktrees WHERE worktree_id = ${worktreeId}
      `)
    ).rows;
    expect(row?.deletion_completed_at).not.toBeNull();
    // The hosted tombstone used the ownership-bound journal cleanup.
    expect(calls).toContainEqual(
      expect.objectContaining({
        url: expect.stringContaining(`/internal/sessions/${rootSessionId}`),
        body: expect.objectContaining({
          cleanup: { mode: 'authorized_journal', cloudAgentSessionId: rootCloudSessionId },
        }),
      })
    );

    // A brand-new deletion of another workspace in the same organization is still denied.
    const otherWorktreeId = 'worktree_22222222-2222-4222-8222-222222222222';
    await client.db.execute(sql`
      INSERT INTO pg_temp.cloud_agent_worktrees (worktree_id, kilo_user_id, organization_id)
      VALUES (${otherWorktreeId}, ${userId}, ${organizationId})
    `);
    await expect(
      beginWorktreeDeletion(envWithSync, {
        worktreeId: otherWorktreeId,
        kiloUserId: userId,
        organizationId,
      })
    ).rejects.toThrow(WORKTREE_ACCESS_DENIED);
  });
});
