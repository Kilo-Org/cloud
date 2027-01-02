import type * as DbClient from '@kilocode/db/client';
import { sql } from 'drizzle-orm';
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

import { createDrizzleClient, getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  PERSONAL_SESSION_TENANT_CONFLICT,
  WORKSPACE_DELETING,
  WORKSPACE_IDENTITY_CONFLICT,
  WORKSPACE_REQUIRES_ROOT_SESSION,
} from '@kilocode/session-ingest-contracts';
import {
  assertHostedWorkspaceSessionDeletable,
  deleteHostedWorkspaceSessionRows,
} from '../../src/services/hosted-workspace-session';

const userId = 'oauth/hosted-workspace-delete-owner';
const otherUserId = 'oauth/hosted-workspace-delete-other';
const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
const secondWorkspaceId = 'worktree_22222222-2222-4222-8222-222222222222';
const rootKiloSessionId = 'ses_11111111111111111111111111';
const rootCloudSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const siblingKiloSessionId = 'ses_22222222222222222222222222';
const siblingCloudSessionId = 'workspace_22222222-2222-4222-8222-222222222222';
const childKiloSessionId = 'ses_33333333333333333333333333';
let client: ReturnType<typeof createDrizzleClient>;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The hosted workspace deletion tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  vi.mocked(getWorkerDb).mockReturnValue(client.db);
  await client.db.execute(sql`
    CREATE TEMP TABLE cloud_agent_worktrees (
      version integer NOT NULL DEFAULT 1,
      worktree_id text PRIMARY KEY,
      kilo_user_id text NOT NULL,
      organization_id uuid,
      closed_session_ids text[] NOT NULL DEFAULT '{}',
      tab_order text[] NOT NULL DEFAULT '{}',
      updated_at timestamptz NOT NULL DEFAULT now(),
      deletion_started_at timestamptz,
      deletion_sole_root_session_id text,
      session_manifest jsonb NOT NULL DEFAULT '[]'::jsonb
    );
    CREATE TEMP TABLE cli_sessions_v2 (
      session_id text NOT NULL,
      kilo_user_id text NOT NULL,
      organization_id uuid,
      parent_session_id text,
      cloud_agent_session_id text,
      cloud_agent_worktree_id text,
      git_url text,
      git_branch text,
      created_on_platform text NOT NULL DEFAULT 'agent-manager',
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (session_id, kilo_user_id)
    );
    CREATE TEMP TABLE cli_session_retirements (
      kilo_user_id text NOT NULL,
      session_id text NOT NULL,
      erase_root_session_id text NOT NULL,
      erase_after timestamptz,
      PRIMARY KEY (kilo_user_id, session_id)
    );
    CREATE TEMP TABLE operation_ledgers (
      id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
      kilo_user_id text NOT NULL,
      domain text NOT NULL,
      intent text NOT NULL,
      operation_key text NOT NULL,
      resource_key text,
      provider_ref text,
      organization_id uuid,
      taxonomy text NOT NULL DEFAULT 'safe-retry',
      canonical_result jsonb,
      status text NOT NULL DEFAULT 'admitted',
      outcome_code text,
      admitted_at timestamptz NOT NULL DEFAULT now(),
      settled_at timestamptz,
      lease_expires_at timestamptz NOT NULL DEFAULT now() + interval '2 minutes',
      expires_at timestamptz NOT NULL DEFAULT now() + interval '30 days',
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (kilo_user_id, domain, operation_key)
    )
  `);
});

afterAll(async () => {
  if (client) await client.pool.end();
});

beforeEach(async () => {
  await client.db.execute(sql`
    TRUNCATE pg_temp.cli_sessions_v2, pg_temp.cloud_agent_worktrees, pg_temp.cli_session_retirements, pg_temp.operation_ledgers
  `);
  await client.db.execute(sql`
    INSERT INTO pg_temp.cloud_agent_worktrees (worktree_id, kilo_user_id, organization_id)
    VALUES (${workspaceId}, ${userId}, NULL)
  `);
  await client.db.execute(sql`
    INSERT INTO pg_temp.cli_sessions_v2 (
      session_id, kilo_user_id, parent_session_id, cloud_agent_session_id, cloud_agent_worktree_id
    ) VALUES
      (${rootKiloSessionId}, ${userId}, NULL, ${rootCloudSessionId}, ${workspaceId}),
      (${siblingKiloSessionId}, ${userId}, NULL, ${siblingCloudSessionId}, ${workspaceId}),
      (${childKiloSessionId}, ${userId}, ${siblingKiloSessionId}, NULL, ${workspaceId})
  `);
});

async function readSessionIds(): Promise<string[]> {
  const result = await client.db.execute<{ session_id: string }>(sql`
    SELECT session_id FROM pg_temp.cli_sessions_v2 ORDER BY session_id
  `);
  return result.rows.map(row => row.session_id);
}

describe('deleteHostedWorkspaceSessionRows', () => {
  const personalRequest = {
    kiloUserId: userId,
    workspaceId,
    sessionId: siblingKiloSessionId,
    cloudAgentSessionId: siblingCloudSessionId,
    requirePersonalSubtree: true,
  } as const;

  it('refuses a mixed tenant subtree without retiring or deleting any row', async () => {
    await client.db.execute(sql`
      UPDATE pg_temp.cli_sessions_v2 SET organization_id = gen_random_uuid()
      WHERE session_id = ${childKiloSessionId}
    `);
    await expect(
      deleteHostedWorkspaceSessionRows(client.db, personalRequest)
    ).rejects.toMatchObject({
      code: PERSONAL_SESSION_TENANT_CONFLICT,
    });
    expect(await readSessionIds()).toEqual([
      rootKiloSessionId,
      siblingKiloSessionId,
      childKiloSessionId,
    ]);
    expect(
      (await client.db.execute(sql`SELECT * FROM pg_temp.cli_session_retirements`)).rows
    ).toEqual([]);
  });

  it('retires the exact personal subtree and replays without touching a reused Cloud ID', async () => {
    const result = await deleteHostedWorkspaceSessionRows(client.db, personalRequest);
    expect(result.deletedSessionIds).toEqual([childKiloSessionId, siblingKiloSessionId]);
    const retired = await client.db.execute(sql`
      SELECT session_id, erase_root_session_id FROM pg_temp.cli_session_retirements ORDER BY session_id
    `);
    expect(retired.rows).toEqual([
      { session_id: siblingKiloSessionId, erase_root_session_id: siblingKiloSessionId },
      { session_id: childKiloSessionId, erase_root_session_id: siblingKiloSessionId },
    ]);
    const replacement = 'ses_44444444444444444444444444';
    await client.db.execute(sql`
      INSERT INTO pg_temp.cli_sessions_v2 (session_id, kilo_user_id, cloud_agent_session_id, cloud_agent_worktree_id)
      VALUES (${replacement}, ${userId}, ${siblingCloudSessionId}, ${workspaceId})
    `);
    await expect(
      deleteHostedWorkspaceSessionRows(client.db, personalRequest)
    ).resolves.toMatchObject({ deleted: false });
    expect(await readSessionIds()).toEqual([rootKiloSessionId, replacement]);
  });

  it('does not rewrite workspace tuples when deleted roots and descendants have no stored tabs', async () => {
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET closed_session_ids = ARRAY[${rootKiloSessionId}], tab_order = ARRAY[${rootKiloSessionId}]
    `);
    const readTuple = async () =>
      (
        await client.db.execute(sql`
          SELECT ctid::text, updated_at FROM pg_temp.cloud_agent_worktrees
          WHERE worktree_id = ${workspaceId}
        `)
      ).rows;
    const before = await readTuple();

    await deleteHostedWorkspaceSessionRows(client.db as unknown as WorkerDb, {
      kiloUserId: userId,
      workspaceId,
      sessionId: siblingKiloSessionId,
      cloudAgentSessionId: siblingCloudSessionId,
    });

    expect(await readSessionIds()).toEqual([rootKiloSessionId]);
    expect(await readTuple()).toEqual(before);
  });

  it('deletes one middle root and its descendants while preserving the workspace and siblings', async () => {
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET closed_session_ids = ARRAY[${siblingKiloSessionId}, ${rootKiloSessionId}, ${childKiloSessionId}],
        tab_order = ARRAY[${rootKiloSessionId}, ${siblingKiloSessionId}, ${childKiloSessionId}]
    `);
    const outcome = await deleteHostedWorkspaceSessionRows(client.db as unknown as WorkerDb, {
      kiloUserId: userId,
      workspaceId,
      sessionId: siblingKiloSessionId,
      cloudAgentSessionId: siblingCloudSessionId,
    });

    expect(outcome.deleted).toBe(true);
    expect(outcome.deletedSessionIds).toEqual([childKiloSessionId, siblingKiloSessionId]);
    expect(await readSessionIds()).toEqual([rootKiloSessionId]);
    const worktrees = await client.db.execute<{ worktree_id: string }>(sql`
      SELECT worktree_id FROM pg_temp.cloud_agent_worktrees
    `);
    expect(worktrees.rows).toEqual([{ worktree_id: workspaceId }]);
    const tabs = await client.db.execute(sql`
      SELECT closed_session_ids, tab_order FROM pg_temp.cloud_agent_worktrees
    `);
    expect(tabs.rows).toEqual([
      { closed_session_ids: [rootKiloSessionId], tab_order: [rootKiloSessionId] },
    ]);
    expect(outcome.rows.every(row => row.cloud_agent_worktree_id === workspaceId)).toBe(true);
  });

  it('preserves the order of surviving workspace tabs when deleting a subtree', async () => {
    const survivorA = 'ses_44444444444444444444444444';
    const survivorB = 'ses_55555555555555555555555555';
    await client.db.execute(sql`
      INSERT INTO pg_temp.cli_sessions_v2 (
        session_id, kilo_user_id, parent_session_id, cloud_agent_worktree_id
      ) VALUES
        (${survivorA}, ${userId}, NULL, ${workspaceId}),
        (${survivorB}, ${userId}, NULL, ${workspaceId})
    `);
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET closed_session_ids = ARRAY[
          ${survivorB},
          ${siblingKiloSessionId},
          ${survivorA},
          ${childKiloSessionId},
          ${rootKiloSessionId}
        ],
        tab_order = ARRAY[
          ${rootKiloSessionId},
          ${survivorA},
          ${childKiloSessionId},
          ${siblingKiloSessionId},
          ${survivorB}
        ]
    `);

    await deleteHostedWorkspaceSessionRows(client.db as unknown as WorkerDb, {
      kiloUserId: userId,
      workspaceId,
      sessionId: siblingKiloSessionId,
      cloudAgentSessionId: siblingCloudSessionId,
    });

    const tabs = await client.db.execute<{
      closed_session_ids: string[];
      tab_order: string[];
    }>(sql`
      SELECT closed_session_ids, tab_order FROM pg_temp.cloud_agent_worktrees
      WHERE worktree_id = ${workspaceId}
    `);
    expect(tabs.rows).toEqual([
      {
        closed_session_ids: [survivorB, survivorA, rootKiloSessionId],
        tab_order: [rootKiloSessionId, survivorA, survivorB],
      },
    ]);
  });

  it('removes only the deleted chats from the workspace membership manifest', async () => {
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET session_manifest = ${JSON.stringify([
        {
          sessionId: rootKiloSessionId,
          cloudAgentSessionId: rootCloudSessionId,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          sessionId: siblingKiloSessionId,
          cloudAgentSessionId: siblingCloudSessionId,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
      ])}::jsonb
      WHERE worktree_id = ${workspaceId}
    `);
    await deleteHostedWorkspaceSessionRows(client.db as unknown as WorkerDb, {
      kiloUserId: userId,
      workspaceId,
      sessionId: siblingKiloSessionId,
      cloudAgentSessionId: siblingCloudSessionId,
    });
    const [row] = (
      await client.db.execute<{ session_manifest: unknown }>(sql`
        SELECT session_manifest FROM pg_temp.cloud_agent_worktrees WHERE worktree_id = ${workspaceId}
      `)
    ).rows;
    expect(row?.session_manifest).toEqual([
      {
        sessionId: rootKiloSessionId,
        cloudAgentSessionId: rootCloudSessionId,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
  });

  it('rejects deleting the final hosted root and leaves the session intact', async () => {
    await deleteHostedWorkspaceSessionRows(client.db as unknown as WorkerDb, {
      kiloUserId: userId,
      workspaceId,
      sessionId: siblingKiloSessionId,
      cloudAgentSessionId: siblingCloudSessionId,
    });

    await expect(
      deleteHostedWorkspaceSessionRows(client.db as unknown as WorkerDb, {
        kiloUserId: userId,
        workspaceId,
        sessionId: rootKiloSessionId,
        cloudAgentSessionId: rootCloudSessionId,
      })
    ).rejects.toMatchObject({
      code: WORKSPACE_REQUIRES_ROOT_SESSION,
    });
    expect(await readSessionIds()).toEqual([rootKiloSessionId]);
  });

  it('deletes the last chat of a version 2 workspace and keeps the workspace', async () => {
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET version = 2
      WHERE worktree_id = ${workspaceId}
    `);
    // Delete the sibling first so the root is the last chat.
    await deleteHostedWorkspaceSessionRows(client.db as unknown as WorkerDb, {
      kiloUserId: userId,
      workspaceId,
      sessionId: siblingKiloSessionId,
      cloudAgentSessionId: siblingCloudSessionId,
    });
    const outcome = await deleteHostedWorkspaceSessionRows(client.db as unknown as WorkerDb, {
      kiloUserId: userId,
      workspaceId,
      sessionId: rootKiloSessionId,
      cloudAgentSessionId: rootCloudSessionId,
    });
    expect(outcome.deleted).toBe(true);
    expect(await readSessionIds()).toEqual([]);
    const worktrees = await client.db.execute<{ worktree_id: string }>(sql`
      SELECT worktree_id FROM pg_temp.cloud_agent_worktrees
    `);
    expect(worktrees.rows).toEqual([{ worktree_id: workspaceId }]);
  });

  it('rejects a session that does not belong to the requested workspace', async () => {
    await client.db.execute(sql`
      INSERT INTO pg_temp.cloud_agent_worktrees (worktree_id, kilo_user_id)
      VALUES (${secondWorkspaceId}, ${userId})
    `);

    await expect(
      deleteHostedWorkspaceSessionRows(client.db as unknown as WorkerDb, {
        kiloUserId: userId,
        workspaceId: secondWorkspaceId,
        sessionId: rootKiloSessionId,
        cloudAgentSessionId: rootCloudSessionId,
      })
    ).rejects.toMatchObject({
      code: WORKSPACE_IDENTITY_CONFLICT,
    });
    expect(await readSessionIds()).toHaveLength(3);
  });

  it('rejects deletion while the workspace is being destroyed', async () => {
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET deletion_started_at = now()
      WHERE worktree_id = ${workspaceId}
    `);

    await expect(
      deleteHostedWorkspaceSessionRows(client.db as unknown as WorkerDb, {
        kiloUserId: userId,
        workspaceId,
        sessionId: siblingKiloSessionId,
        cloudAgentSessionId: siblingCloudSessionId,
      })
    ).rejects.toMatchObject({
      code: WORKSPACE_DELETING,
    });
    expect(await readSessionIds()).toHaveLength(3);
  });

  it('does not delete rows owned by another user', async () => {
    const outcome = await deleteHostedWorkspaceSessionRows(client.db as unknown as WorkerDb, {
      kiloUserId: otherUserId,
      workspaceId,
      sessionId: siblingKiloSessionId,
      cloudAgentSessionId: siblingCloudSessionId,
    });

    expect(outcome.deleted).toBe(false);
    expect(await readSessionIds()).toHaveLength(3);
  });
});

describe('assertHostedWorkspaceSessionDeletable', () => {
  it('returns the workspace for a middle root', async () => {
    await expect(
      assertHostedWorkspaceSessionDeletable(client.db as unknown as WorkerDb, {
        kiloUserId: userId,
        sessionId: siblingKiloSessionId,
        cloudAgentSessionId: siblingCloudSessionId,
      })
    ).resolves.toEqual({ workspaceId });
  });

  it('rejects the final root', async () => {
    await deleteHostedWorkspaceSessionRows(client.db as unknown as WorkerDb, {
      kiloUserId: userId,
      workspaceId,
      sessionId: siblingKiloSessionId,
      cloudAgentSessionId: siblingCloudSessionId,
    });

    await expect(
      assertHostedWorkspaceSessionDeletable(client.db as unknown as WorkerDb, {
        kiloUserId: userId,
        sessionId: rootKiloSessionId,
        cloudAgentSessionId: rootCloudSessionId,
      })
    ).rejects.toMatchObject({
      code: WORKSPACE_REQUIRES_ROOT_SESSION,
    });
  });
});
