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
  getSessionIngestDO: vi.fn(() => {
    throw new Error('Workspace registration must not access SessionIngestDO');
  }),
  CLONE_ITEM_TYPES: ['session', 'message', 'part', 'session_diff'],
}));

import { createDrizzleClient, getWorkerDb } from '@kilocode/db/client';
import type { SessionIngestRPC } from '../../src/session-ingest-rpc';
import { cloudAgentRpc } from '../../src/rpc-test-auth';

const userId = 'oauth/workspace-registration-owner';
const otherUserId = 'oauth/workspace-registration-other';
const organizationId = '11111111-1111-4111-8111-111111111111';
const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
const otherWorktreeId = 'worktree_22222222-2222-4222-8222-222222222222';
const otherParentWorktreeId = 'worktree_55555555-5555-4555-8555-555555555555';
let client: ReturnType<typeof createDrizzleClient>;
let rpc: SessionIngestRPC;

type RegistrationInput = Parameters<SessionIngestRPC['registerCloudAgentWorkspace']>[0];

function personalInput(overrides: Partial<RegistrationInput> = {}): RegistrationInput {
  return {
    worktreeId,
    kiloUserId: userId,
    sandboxId: 'sandbox-1',
    sandboxProvider: 'cloudflare-containers',
    ...overrides,
  };
}

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The workspace registration tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  vi.mocked(getWorkerDb).mockReturnValue(client.db);
  rpc = cloudAgentRpc(
    { waitUntil() {}, passThroughOnException() {}, props: { caller: 'cloud-agent-next' } } as never,
    { HYPERDRIVE: { connectionString } } as never
  );
  await client.db.execute(sql`
    CREATE TEMP TABLE organizations (
      id uuid PRIMARY KEY,
      parent_organization_id uuid,
      deleted_at timestamptz
    );
    CREATE TEMP TABLE organization_memberships (
      id uuid PRIMARY KEY,
      organization_id uuid NOT NULL,
      kilo_user_id text NOT NULL,
      role text NOT NULL
    );
    CREATE TEMP TABLE organization_service_accounts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL,
      kilo_user_id text NOT NULL,
      name text NOT NULL,
      status text NOT NULL DEFAULT 'active',
      deleted_at timestamptz
    );
    CREATE TEMP TABLE cli_sessions_v2 (LIKE public.cli_sessions_v2);
    CREATE TEMP TABLE cloud_agent_pr_watches (LIKE public.cloud_agent_pr_watches);
    CREATE TEMP TABLE cloud_agent_worktrees (LIKE public.cloud_agent_worktrees INCLUDING ALL)
  `);
});

afterAll(async () => {
  if (client) await client.pool.end();
});

beforeEach(async () => {
  await client.db.execute(sql`
    TRUNCATE pg_temp.cloud_agent_worktrees, pg_temp.organization_service_accounts,
      pg_temp.organization_memberships, pg_temp.organizations
  `);
  await client.db.execute(sql`
    INSERT INTO pg_temp.organizations (id, parent_organization_id, deleted_at)
    VALUES (${organizationId}, NULL, NULL)
  `);
  await client.db.execute(sql`
    INSERT INTO pg_temp.organization_memberships (id, organization_id, kilo_user_id, role)
    VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ${organizationId}, ${userId}, 'member')
  `);
});

describe('registerCloudAgentWorkspace', () => {
  it('creates the worktree row and its first runtime location in one write', async () => {
    await expect(rpc.registerCloudAgentWorkspace(personalInput())).resolves.toEqual({
      status: 'ready',
      created: true,
    });

    const { rows } = await client.db.execute(sql`
      SELECT kilo_user_id, organization_id, version, runtime_locations
      FROM pg_temp.cloud_agent_worktrees WHERE worktree_id = ${worktreeId}
    `);
    expect(rows).toEqual([
      {
        kilo_user_id: userId,
        organization_id: null,
        version: 2,
        runtime_locations: [{ sandboxId: 'sandbox-1', provider: 'cloudflare-containers' }],
      },
    ]);
  });

  it('stays idempotent on the worktree id without duplicating the location', async () => {
    await rpc.registerCloudAgentWorkspace(personalInput());
    await expect(rpc.registerCloudAgentWorkspace(personalInput())).resolves.toEqual({
      status: 'ready',
      created: false,
    });
    const rows = (
      await client.db.execute(sql`
        SELECT runtime_locations FROM pg_temp.cloud_agent_worktrees
        WHERE worktree_id = ${worktreeId}
      `)
    ).rows as { runtime_locations: unknown }[];
    expect(rows[0]?.runtime_locations).toEqual([
      { sandboxId: 'sandbox-1', provider: 'cloudflare-containers' },
    ]);
  });

  it.each([
    ['parentWorktreeId', otherParentWorktreeId],
    ['gitUrl', 'https://example.com/o/other'],
    ['gitBranch', 'other-branch'],
  ] as const)('refuses a registration replay with a different %s', async (field, value) => {
    const parentWorktreeId = 'worktree_33333333-3333-4333-8333-333333333333';
    await client.db.execute(sql`
      INSERT INTO pg_temp.cloud_agent_worktrees (worktree_id, kilo_user_id, git_url)
      VALUES
        (${parentWorktreeId}, ${userId}, 'https://example.com/o/r'),
        (${otherParentWorktreeId}, ${userId}, 'https://example.com/o/r')
    `);
    const input = personalInput({
      gitUrl: 'https://example.com/o/r',
      gitBranch: 'working',
      parentWorktreeId: field === 'parentWorktreeId' ? parentWorktreeId : undefined,
      baseBranch: 'main',
      baseSha: 'a'.repeat(40),
    });
    await expect(rpc.registerCloudAgentWorkspace(input)).resolves.toEqual({
      status: 'ready',
      created: true,
    });

    await expect(rpc.registerCloudAgentWorkspace({ ...input, [field]: value })).resolves.toEqual({
      status: 'rejected',
      code: 'workspace_identity_conflict',
    });
  });

  it('accepts the initial location even after another location is recorded', async () => {
    const input = personalInput();
    await rpc.registerCloudAgentWorkspace(input);
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET runtime_locations = runtime_locations || '[{"sandboxId":"sandbox-2","provider":"vercel"}]'
      WHERE worktree_id = ${worktreeId}
    `);

    await expect(rpc.registerCloudAgentWorkspace(input)).resolves.toEqual({
      status: 'ready',
      created: false,
    });
    await expect(
      rpc.registerCloudAgentWorkspace(
        personalInput({ sandboxId: 'sandbox-2', sandboxProvider: 'vercel' })
      )
    ).resolves.toEqual({ status: 'rejected', code: 'workspace_identity_conflict' });
  });

  it('refuses a version 2 workspace without an initial location', async () => {
    await client.db.execute(sql`
      INSERT INTO pg_temp.cloud_agent_worktrees (worktree_id, kilo_user_id, version)
      VALUES (${worktreeId}, ${userId}, 2)
    `);
    await expect(rpc.registerCloudAgentWorkspace(personalInput())).resolves.toEqual({
      status: 'rejected',
      code: 'workspace_identity_conflict',
    });
  });

  it('preserves a newer base during registration replay', async () => {
    const input = personalInput({
      gitUrl: 'https://example.com/o/r',
      gitBranch: 'working',
      baseBranch: 'main',
      baseSha: 'a'.repeat(40),
    });
    await expect(rpc.registerCloudAgentWorkspace(input)).resolves.toEqual({
      status: 'ready',
      created: true,
    });
    const newerBaseSha = 'b'.repeat(40);
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET base_branch = 'new-base', base_sha = ${newerBaseSha}
      WHERE worktree_id = ${worktreeId}
    `);

    await expect(rpc.registerCloudAgentWorkspace(input)).resolves.toEqual({
      status: 'ready',
      created: false,
    });
    const { rows } = await client.db.execute(sql`
      SELECT base_branch, base_sha, runtime_locations FROM pg_temp.cloud_agent_worktrees
      WHERE worktree_id = ${worktreeId}
    `);
    expect(rows).toEqual([
      {
        base_branch: 'new-base',
        base_sha: newerBaseSha,
        runtime_locations: [{ sandboxId: 'sandbox-1', provider: 'cloudflare-containers' }],
      },
    ]);
  });

  it('refuses to rebind a workspace to another sandbox', async () => {
    await rpc.registerCloudAgentWorkspace(personalInput());
    await expect(
      rpc.registerCloudAgentWorkspace(personalInput({ sandboxId: 'sandbox-2' }))
    ).resolves.toEqual({ status: 'rejected', code: 'workspace_identity_conflict' });
  });

  it('checks organization membership and refuses a different owner or tenant on replay', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        rpc.registerCloudAgentWorkspace(personalInput({ organizationId, kiloUserId: otherUserId }))
      ).resolves.toEqual({ status: 'rejected', code: 'organization_access_denied' });
      expect(warn).toHaveBeenCalledWith({
        event: 'cloud_agent_workspace_registration_refused',
        reason: 'organization_access_denied',
      });
    } finally {
      warn.mockRestore();
    }
    await expect(
      rpc.registerCloudAgentWorkspace(personalInput({ organizationId }))
    ).resolves.toEqual({ status: 'ready', created: true });
    await expect(rpc.registerCloudAgentWorkspace(personalInput())).resolves.toEqual({
      status: 'rejected',
      code: 'workspace_identity_conflict',
    });
    await expect(
      rpc.registerCloudAgentWorkspace(personalInput({ kiloUserId: otherUserId }))
    ).resolves.toEqual({ status: 'rejected', code: 'workspace_identity_conflict' });
  });

  it('refuses a workspace whose deletion has started', async () => {
    await rpc.registerCloudAgentWorkspace(personalInput());
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees SET deletion_started_at = now()
      WHERE worktree_id = ${worktreeId}
    `);
    await expect(rpc.registerCloudAgentWorkspace(personalInput())).resolves.toEqual({
      status: 'rejected',
      code: 'workspace_deleting',
    });
  });

  it('refuses to convert a legacy chat workspace', async () => {
    await client.db.execute(sql`
      INSERT INTO pg_temp.cloud_agent_worktrees (worktree_id, kilo_user_id)
      VALUES (${worktreeId}, ${userId})
    `);
    await expect(rpc.registerCloudAgentWorkspace(personalInput())).resolves.toEqual({
      status: 'rejected',
      code: 'workspace_identity_conflict',
    });
  });

  it('records a stack parent only when it is the owner and not deleting', async () => {
    const parentWorktreeId = 'worktree_33333333-3333-4333-8333-333333333333';
    await client.db.execute(sql`
      INSERT INTO pg_temp.cloud_agent_worktrees (worktree_id, kilo_user_id, git_url)
      VALUES (${parentWorktreeId}, ${userId}, 'git@github.com:O/R.git')
    `);
    await expect(
      rpc.registerCloudAgentWorkspace(
        personalInput({
          gitUrl: 'git@github.com:O/R.git',
          parentWorktreeId,
        })
      )
    ).resolves.toEqual({ status: 'ready', created: true });
    await expect(
      rpc.registerCloudAgentWorkspace(
        personalInput({ gitUrl: 'https://github.com/o/r', parentWorktreeId })
      )
    ).resolves.toEqual({ status: 'ready', created: false });
    const { rows } = await client.db.execute(sql`
      SELECT parent_worktree_id, git_url, git_branch FROM pg_temp.cloud_agent_worktrees
      WHERE worktree_id = ${worktreeId}
    `);
    expect(rows).toEqual([
      {
        parent_worktree_id: parentWorktreeId,
        git_url: 'https://github.com/o/r',
        git_branch: null,
      },
    ]);
    await expect(
      rpc.listCloudAgentWorkspaces({ kiloUserId: userId, repositoryUrl: 'https://github.com/o/r' })
    ).resolves.toMatchObject({
      items: [
        {
          workspaceId: worktreeId,
          gitUrl: 'https://github.com/o/r',
          gitBranch: null,
          sessions: [],
        },
      ],
    });

    await expect(
      rpc.registerCloudAgentWorkspace(
        personalInput({
          worktreeId: otherWorktreeId,
          gitUrl: 'https://github.com/acme/other',
          parentWorktreeId: 'worktree_44444444-4444-4444-8444-444444444444',
        })
      )
    ).resolves.toEqual({ status: 'rejected', code: 'workspace_identity_conflict' });
  });

  it('registers a repository workspace and keeps its working branch', async () => {
    await expect(
      rpc.registerCloudAgentWorkspace(
        personalInput({
          gitUrl: 'git@github.com:Acme/Example.git',
          gitBranch: 'kilo/working',
          baseBranch: 'main',
          name: 'Example workspace',
        })
      )
    ).resolves.toEqual({ status: 'ready', created: true });
    const rows = (
      await client.db.execute(sql`
        SELECT * FROM pg_temp.cloud_agent_worktrees WHERE worktree_id = ${worktreeId}
      `)
    ).rows as {
      git_url: string;
      git_branch: string;
      base_branch: string;
      name: string;
    }[];
    const row = rows[0];
    expect(row).toMatchObject({
      git_url: 'https://github.com/acme/example',
      git_branch: 'kilo/working',
      base_branch: 'main',
      name: 'Example workspace',
    });
  });

  it.each([
    {
      label: 'the base branch',
      gitUrl: 'git@github.com:O/R.git',
      storedUrl: 'https://github.com/o/r',
    },
    { label: 'a branch without a repository', gitUrl: undefined, storedUrl: null },
  ])('does not record $label as the working branch', async ({ gitUrl, storedUrl }) => {
    const input = personalInput({
      gitUrl,
      gitBranch: gitUrl ? 'main' : 'working',
      baseBranch: 'main',
    });
    await expect(rpc.registerCloudAgentWorkspace(input)).resolves.toEqual({
      status: 'ready',
      created: true,
    });
    await expect(rpc.registerCloudAgentWorkspace(input)).resolves.toEqual({
      status: 'ready',
      created: false,
    });
    const { rows } = await client.db.execute(sql`
      SELECT git_url, git_branch FROM pg_temp.cloud_agent_worktrees
      WHERE worktree_id = ${worktreeId}
    `);
    expect(rows).toEqual([{ git_url: storedUrl, git_branch: null }]);
  });

  it('refuses to stack on a same-owner parent from another repository', async () => {
    await rpc.registerCloudAgentWorkspace(
      personalInput({ worktreeId: otherWorktreeId, gitUrl: 'https://github.com/o/other' })
    );
    await expect(
      rpc.registerCloudAgentWorkspace(
        personalInput({ parentWorktreeId: otherWorktreeId, gitUrl: 'git@github.com:O/R.git' })
      )
    ).resolves.toEqual({ status: 'rejected', code: 'workspace_identity_conflict' });
    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: userId, workspaceId: worktreeId })
    ).resolves.toBeNull();
  });

  it('registers, lists and deletes a zero-chat workspace through RPC', async () => {
    const workspace = { kiloUserId: userId, workspaceId: worktreeId } as const;
    const deletion = { kiloUserId: userId, worktreeId } as const;

    const registered = await rpc.registerCloudAgentWorkspace(personalInput());
    expect(registered).toEqual({ status: 'ready', created: true });
    const listed = await rpc.listCloudAgentWorkspaces(workspace);
    expect(listed.items).toMatchObject([
      { workspaceId: worktreeId, deletionState: 'active', sessions: [] },
    ]);

    const started = await rpc.beginCloudAgentWorktreeDeletion(deletion);
    expect(started).toMatchObject({
      completed: false,
      manifest: { sessions: [] },
      runtimeLocations: [{ sandboxId: 'sandbox-1', provider: 'cloudflare-containers' }],
    });
    const completed = await rpc.completeCloudAgentWorktreeDeletion(deletion);
    expect(completed).toEqual({ success: true, deletedSessionIds: [] });
    const afterDelete = await rpc.listCloudAgentWorkspaces(workspace);
    expect(afterDelete.items).toEqual([]);
    const tombstone = await rpc.getCloudAgentWorkspace(workspace);
    expect(tombstone).toMatchObject({
      deletionState: 'deleted',
      sessions: [],
    });
    const { rows } = await client.db.execute(sql`
      SELECT version, runtime_locations FROM pg_temp.cloud_agent_worktrees
      WHERE worktree_id = ${worktreeId}
    `);
    expect(rows).toEqual([{ version: 2, runtime_locations: [] }]);
  });
});
