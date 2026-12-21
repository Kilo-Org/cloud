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

vi.mock('../../src/dos/SessionIngestDO', () => ({
  getSessionIngestDO: vi.fn(() => ({
    isDeleted: async () => false,
    clearForWorktree: vi.fn(),
  })),
}));

vi.mock('../../src/dos/SessionAccessCacheDO', () => ({
  getSessionAccessCacheDO: vi.fn(() => ({ deleteSession: vi.fn() })),
}));

vi.mock('../../src/dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(() => ({
    notifySessionEvent: vi.fn(),
    clearSession: vi.fn(),
  })),
}));

const tombstones = vi.hoisted(() => ({
  calls: [] as Array<{ kiloSessionId: string; cloudAgentSessionId: string }>,
}));
vi.mock('../../src/services/session-sync-hosted-lifecycle', async importOriginal => ({
  ...(await importOriginal<object>()),
  tombstoneSessionSyncSession: vi.fn(
    async (input: { kiloSessionId: string; cloudAgentSessionId: string }) => {
      tombstones.calls.push({
        kiloSessionId: input.kiloSessionId,
        cloudAgentSessionId: input.cloudAgentSessionId,
      });
      return 'deleted' as const;
    }
  ),
}));

import { createDrizzleClient, getWorkerDb, type DrizzleClient } from '@kilocode/db/client';
import { firstWorktreeSessionId } from '../../src/services/worktree-allocation';
import { beginWorktreeDeletion, deleteWorktreeContent } from '../../src/services/worktree-deletion';
import type { SessionIngestRPC } from '../../src/session-ingest-rpc';
import { cloudAgentRpc } from '../../src/rpc-test-auth';
import type { Env } from '../../src/env';

const worktreeId = 'worktree_00000000-0000-4000-8000-0000000000a1';
const userId = 'oauth/sandbox-v1-anchor-fixture';
let client: DrizzleClient;
let rpc: SessionIngestRPC;
const env = { HYPERDRIVE: { connectionString: 'postgres://unused' } } as Env;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The sandbox v1 anchor tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  vi.mocked(getWorkerDb).mockReturnValue(client.db);
  rpc = cloudAgentRpc(
    { waitUntil() {}, props: { caller: 'cloud-agent-next' } } as never,
    { ...env, HYPERDRIVE: { connectionString } } as never
  );
  await client.db.execute(sql`
    CREATE TEMP TABLE cloud_agent_worktrees (LIKE public.cloud_agent_worktrees INCLUDING DEFAULTS);
    CREATE TEMP TABLE cli_sessions_v2 (LIKE public.cli_sessions_v2 INCLUDING DEFAULTS);
    ALTER TABLE pg_temp.cloud_agent_worktrees ADD PRIMARY KEY (worktree_id);
    ALTER TABLE pg_temp.cli_sessions_v2 ADD PRIMARY KEY (session_id, kilo_user_id);
  `);
  await client.db.execute(sql`
    INSERT INTO kilocode_users (
      id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id
    ) VALUES (
      ${userId},
      'sandbox-v1-anchor@example.test',
      'Sandbox v1 anchor fixture',
      'https://example.test/avatar.png',
      'cus_fixture'
    )
    ON CONFLICT (id) DO NOTHING
  `);
});

afterAll(async () => {
  if (!client) return;
  await client.db.execute(sql`DELETE FROM kilocode_users WHERE id = ${userId}`);
  await client.pool.end();
});

beforeEach(async () => {
  vi.clearAllMocks();
  tombstones.calls = [];
  await client.db.execute(sql`
    TRUNCATE pg_temp.cli_sessions_v2, pg_temp.cloud_agent_worktrees
  `);
});

const sessionId = 'ses_00000000000000000000000001';
const proposedId = 'workspace_00000000-0000-4000-8000-0000000000b2';

async function registerSandbox() {
  return rpc.registerCloudAgentWorkspace({
    worktreeId,
    kiloUserId: userId,
    sandboxId: 'ses_fixture',
    sandboxProvider: 'cloudflare-containers',
  });
}

async function createWithAnchor(cloudAgentSessionId: string = proposedId) {
  return rpc.createSessionForCloudAgent({
    sessionId,
    kiloUserId: userId,
    cloudAgentSessionId,
    preferWorkspaceAnchor: true,
    cloudAgentWorktreeId: worktreeId,
    cloudAgentWorktreeLocation: {
      sandboxId: 'ses_fixture',
      provider: 'cloudflare-containers',
    },
    createdOnPlatform: 'sandbox-v1',
  });
}

async function readManifest(): Promise<Array<{ sessionId: string; cloudAgentSessionId: string }>> {
  const result = await client.db.execute(sql`
    SELECT session_manifest FROM pg_temp.cloud_agent_worktrees WHERE worktree_id = ${worktreeId}
  `);
  return result.rows[0]?.session_manifest as Array<{
    sessionId: string;
    cloudAgentSessionId: string;
  }>;
}

describe('a sandbox v1 first chat with a preferred workspace anchor', () => {
  it('records the anchor the row binds in the workspace manifest', async () => {
    const anchor = firstWorktreeSessionId(worktreeId);
    await registerSandbox();

    await expect(createWithAnchor()).resolves.toMatchObject({ status: 'ready' });

    const [row] = (
      await client.db.execute(sql`
        SELECT cloud_agent_session_id, cloud_agent_session_scope_id, cloud_agent_worktree_id
        FROM pg_temp.cli_sessions_v2
        WHERE session_id = ${sessionId} AND kilo_user_id = ${userId}
      `)
    ).rows as Array<{
      cloud_agent_session_id: string;
      cloud_agent_session_scope_id: string;
      cloud_agent_worktree_id: string;
    }>;
    expect(row).toMatchObject({
      cloud_agent_session_id: anchor,
      cloud_agent_session_scope_id: anchor,
      cloud_agent_worktree_id: worktreeId,
    });
    expect(await readManifest()).toEqual([
      { sessionId, cloudAgentSessionId: anchor, createdAt: expect.any(String) },
    ]);
  });

  it('tombstones the anchored binding the deletion journal names', async () => {
    const anchor = firstWorktreeSessionId(worktreeId);
    await registerSandbox();
    await createWithAnchor();
    expect(await readManifest()).toEqual([
      { sessionId, cloudAgentSessionId: anchor, createdAt: expect.any(String) },
    ]);

    const state = await beginWorktreeDeletion(env, { worktreeId, kiloUserId: userId });
    expect(state.manifest.sessions).toEqual([{ sessionId, cloudAgentSessionId: anchor }]);

    await deleteWorktreeContent(env, { worktreeId, kiloUserId: userId });
    expect(tombstones.calls).toEqual([{ kiloSessionId: sessionId, cloudAgentSessionId: anchor }]);
  });

  it('keeps the anchored manifest entry when a replay proposes another id', async () => {
    const anchor = firstWorktreeSessionId(worktreeId);
    await registerSandbox();
    await createWithAnchor();
    // A manifest without this anchor can only be repaired by the replay's own append.
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees SET session_manifest = '[]'::jsonb
      WHERE worktree_id = ${worktreeId}
    `);

    await expect(
      createWithAnchor('workspace_00000000-0000-4000-8000-0000000000c3')
    ).resolves.toMatchObject({ status: 'ready' });
    expect(await readManifest()).toEqual([
      { sessionId, cloudAgentSessionId: anchor, createdAt: expect.any(String) },
    ]);
  });
});
