import type * as DbClient from '@kilocode/db/client';
import { sql } from 'drizzle-orm';
import { NodePgPreparedQuery } from 'drizzle-orm/node-postgres';
import type { PreparedQueryConfig } from 'drizzle-orm/pg-core';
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
    throw new Error('Workspace catalog must not access SessionIngestDO');
  }),
  CLONE_ITEM_TYPES: ['session', 'message', 'part', 'session_diff'],
}));

import { createDrizzleClient, getWorkerDb } from '@kilocode/db/client';
import { getSessionIngestDO } from '../../src/dos/SessionIngestDO';
import type { SessionIngestRPC } from '../../src/session-ingest-rpc';
import { cloudAgentRpc } from '../../src/rpc-test-auth';

const userId = 'oauth/workspace-catalog-owner';
const otherUserId = 'oauth/workspace-catalog-other';
const organizationId = '11111111-1111-4111-8111-111111111111';
const firstWorkspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
const secondWorkspaceId = 'worktree_22222222-2222-4222-8222-222222222222';
const deletedWorkspaceId = 'worktree_33333333-3333-4333-8333-333333333333';
let client: ReturnType<typeof createDrizzleClient>;
let rpc: SessionIngestRPC;
let testSchema: string;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The workspace catalog tests require a local PostgreSQL database');
  }
  testSchema = `workspace_catalog_${crypto.randomUUID().replaceAll('-', '')}`;
  client = createDrizzleClient({
    connectionString,
    poolConfig: { max: 2, options: `-c search_path=${testSchema}` },
    ssl: false,
  });
  await client.db.execute(sql`CREATE SCHEMA ${sql.identifier(testSchema)}`);
  vi.mocked(getWorkerDb).mockReturnValue(client.db);
  rpc = cloudAgentRpc(
    { waitUntil() {}, passThroughOnException() {}, props: { caller: 'cloud-agent-next' } } as never,
    { HYPERDRIVE: { connectionString } } as never
  );
  await client.db.execute(sql`
    CREATE TABLE organizations (
      id uuid PRIMARY KEY,
      parent_organization_id uuid,
      deleted_at timestamptz
    );
    CREATE TABLE organization_memberships (
      id uuid PRIMARY KEY,
      organization_id uuid NOT NULL,
      kilo_user_id text NOT NULL,
      role text NOT NULL
    );
    CREATE TABLE organization_service_accounts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL,
      kilo_user_id text NOT NULL,
      name text NOT NULL,
      status text NOT NULL DEFAULT 'active',
      deleted_at timestamptz
    );
    CREATE TABLE cloud_agent_worktrees (
      worktree_id text PRIMARY KEY,
      kilo_user_id text NOT NULL,
      organization_id uuid,
      name text,
      base_branch text,
      git_branch text,
      git_url text,
      version integer NOT NULL DEFAULT 1,
      created_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL,
      deletion_started_at timestamptz,
      deletion_completed_at timestamptz,
      deletion_sole_root_session_id text,
      deletion_manifest jsonb,
      runtime_locations jsonb,
      deleted_session_ids text[],
      session_manifest jsonb NOT NULL DEFAULT '[]'::jsonb
    );
    CREATE TABLE cli_sessions_v2 (
      session_id text NOT NULL,
      kilo_user_id text NOT NULL,
      organization_id uuid,
      parent_session_id text,
      cloud_agent_session_id text,
      cloud_agent_worktree_id text,
      title text,
      git_url text,
      git_branch text,
      profile_id uuid,
      created_on_platform text NOT NULL,
      created_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL,
      last_activity_at timestamptz,
      status text,
      cloud_agent_session_scope_id text,
      PRIMARY KEY (session_id, kilo_user_id)
    )
  `);
});

afterAll(async () => {
  if (!client) return;
  try {
    await client.db.execute(sql`DROP SCHEMA IF EXISTS ${sql.identifier(testSchema)} CASCADE`);
  } finally {
    await client.pool.end();
  }
});

beforeEach(async () => {
  await client.db.execute(sql`
    TRUNCATE cli_sessions_v2, cloud_agent_worktrees,
      organization_service_accounts, organization_memberships, organizations
  `);
  await client.db.execute(sql`
    INSERT INTO organizations (id, parent_organization_id, deleted_at)
    VALUES (${organizationId}, NULL, NULL)
  `);
  await client.db.execute(sql`
    INSERT INTO organization_memberships (id, organization_id, kilo_user_id, role)
    VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ${organizationId}, ${userId}, 'member')
  `);
  await client.db.execute(sql`
    INSERT INTO cloud_agent_worktrees (
      worktree_id, kilo_user_id, organization_id, name, created_at, updated_at,
      deletion_started_at, deletion_completed_at
    ) VALUES
      (${firstWorkspaceId}, ${userId}, ${organizationId}, 'First', '2026-01-01', '2026-01-05', NULL, NULL),
      (${secondWorkspaceId}, ${userId}, NULL, 'Second', '2026-01-02', '2026-01-06', '2026-01-07', NULL),
      (${deletedWorkspaceId}, ${userId}, NULL, NULL, '2026-01-03', '2026-01-08', '2026-01-07', '2026-01-08')
  `);
  await client.db.execute(sql`
    INSERT INTO cli_sessions_v2 (
      session_id, kilo_user_id, organization_id, parent_session_id,
      cloud_agent_session_id, cloud_agent_worktree_id, title, git_url, git_branch,
      profile_id, created_on_platform, created_at, updated_at, last_activity_at
    ) VALUES
      ('ses_11111111111111111111111111', ${userId}, ${organizationId}, NULL,
       'workspace_root_1', ${firstWorkspaceId}, 'Canonical', NULL,
       NULL, NULL, 'cloud-agent-web', '2026-01-01', '2026-01-04', '2026-01-04'),
      ('ses_22222222222222222222222222', ${userId}, ${organizationId}, NULL,
       'workspace_root_2', ${firstWorkspaceId}, 'Sibling', 'https://github.com/acme/repo',
       'feature', '22222222-2222-4222-8222-222222222222', 'cloud-agent-web', '2026-01-02', '2026-01-05', '2026-01-05'),
      ('ses_33333333333333333333333333', ${userId}, NULL, NULL,
       'workspace_root_3', ${secondWorkspaceId}, 'Second root', 'https://github.com/acme/repo',
       'main', NULL, 'cloud-agent-web', '2026-01-02', '2026-01-06', '2026-01-06'),
      ('ses_44444444444444444444444444', ${userId}, ${organizationId},
       'ses_11111111111111111111111111', NULL, ${firstWorkspaceId}, 'Child',
       'https://github.com/acme/repo', 'main', NULL, 'cloud-agent-web',
       '2026-01-03', '2026-01-07', '2026-01-07'),
      ('ses_55555555555555555555555555', ${otherUserId}, NULL, NULL,
       'workspace_other', 'worktree_55555555-5555-4555-8555-555555555555', 'Other',
       'https://github.com/acme/repo', 'main', NULL, 'cloud-agent-web',
       '2026-01-03', '2026-01-07', '2026-01-07')
  `);
});

describe('hosted workspace catalog PostgreSQL queries', () => {
  it('groups roots, excludes children and tombstones, and filters by canonical root repository', async () => {
    const page = await rpc.listCloudAgentWorkspaces({
      kiloUserId: userId,
      repositoryUrl: 'git@github.com:ACME/REPO.git',
      sessionLimit: 10,
    });

    expect(page.items.map(item => item.workspaceId)).toEqual([secondWorkspaceId, firstWorkspaceId]);
    expect(page.items[0]).toMatchObject({
      deletionState: 'deleting',
      repositoryProvider: 'github',
    });
    expect(page.items[1]).toMatchObject({
      gitUrl: 'https://github.com/acme/repo',
      gitBranch: 'feature',
      profileId: '22222222-2222-4222-8222-222222222222',
      deletionState: 'active',
      sessions: [
        { workspaceId: firstWorkspaceId, title: 'Sibling' },
        { workspaceId: firstWorkspaceId, title: 'Canonical' },
      ],
    });
    await expect(
      rpc.listCloudAgentWorkspaces({
        kiloUserId: userId,
        repositoryUrl: 'https://gitlab.com/acme/other',
      })
    ).resolves.toEqual({ items: [], nextCursor: null });
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  const recordedBranch = 'kilo/royal-dolphin-zm3';
  const sessionBranch = 'feature/legacy';

  it.each([
    ['uses the recorded branch without a session branch', recordedBranch, null, recordedBranch],
    [
      'prefers the recorded branch over the session branch',
      recordedBranch,
      sessionBranch,
      recordedBranch,
    ],
    ['falls back when the worktree branch is missing', null, sessionBranch, sessionBranch],
    ['falls back when the worktree branch is invalid', 'bad\nbranch', sessionBranch, sessionBranch],
    ['returns null rather than the comparison base when both are missing', null, null, null],
    ['returns null when both branches are invalid', '', 'bad\nbranch', null],
  ])('%s in list and detail', async (_label, worktreeBranch, rootBranch, expectedBranch) => {
    await client.db.execute(sql`
      UPDATE cloud_agent_worktrees
      SET base_branch = 'main', git_branch = ${worktreeBranch}
      WHERE worktree_id = ${firstWorkspaceId}
    `);
    await client.db.execute(sql`
      UPDATE cli_sessions_v2
      SET git_branch = ${rootBranch}
      WHERE session_id = 'ses_22222222222222222222222222'
    `);

    const page = await rpc.listCloudAgentWorkspaces({ kiloUserId: userId });
    expect(page.items.find(item => item.workspaceId === firstWorkspaceId)).toMatchObject({
      gitBranch: expectedBranch,
    });
    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: userId, workspaceId: firstWorkspaceId })
    ).resolves.toMatchObject({ gitBranch: expectedBranch });
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('revokes organization visibility immediately and denies workspace ID guessing', async () => {
    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: userId, workspaceId: firstWorkspaceId })
    ).resolves.toMatchObject({ workspaceId: firstWorkspaceId });

    await client.db.execute(sql`
      DELETE FROM organization_memberships
      WHERE organization_id = ${organizationId} AND kilo_user_id = ${userId}
    `);

    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: userId, workspaceId: firstWorkspaceId })
    ).resolves.toBeNull();
    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: otherUserId, workspaceId: secondWorkspaceId })
    ).resolves.toBeNull();
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('excludes completed tombstones from lists but returns an authorized tombstone by ID', async () => {
    await expect(rpc.listCloudAgentWorkspaces({ kiloUserId: userId })).resolves.toMatchObject({
      items: expect.not.arrayContaining([
        expect.objectContaining({ workspaceId: deletedWorkspaceId }),
      ]),
    });
    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: userId, workspaceId: deletedWorkspaceId })
    ).resolves.toMatchObject({
      workspaceId: deletedWorkspaceId,
      deletionState: 'deleted',
      sessions: [],
    });
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('narrows lists and root lookups to a hosted tenant before paginating', async () => {
    const otherOrganizationId = '66666666-6666-4666-8666-666666666666';
    const otherWorkspaceId = 'worktree_66666666-6666-4666-8666-666666666666';
    const otherRoot = 'ses_66666666666666666666666666';
    await client.db.execute(sql`
      INSERT INTO organizations (id, parent_organization_id, deleted_at)
      VALUES (${otherOrganizationId}, NULL, NULL)
    `);
    await client.db.execute(sql`
      INSERT INTO organization_memberships (id, organization_id, kilo_user_id, role)
      VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ${otherOrganizationId}, ${userId}, 'member')
    `);
    // The newest workspace and root belong to the second organization, so an unfiltered first
    // page of one would hold only them.
    await client.db.execute(sql`
      INSERT INTO cloud_agent_worktrees (
        worktree_id, kilo_user_id, organization_id, name, created_at, updated_at
      ) VALUES (${otherWorkspaceId}, ${userId}, ${otherOrganizationId}, 'Other', '2026-01-09', '2026-01-10')
    `);
    await client.db.execute(sql`
      INSERT INTO cli_sessions_v2 (
        session_id, kilo_user_id, organization_id, parent_session_id,
        cloud_agent_session_id, cloud_agent_worktree_id, title, created_on_platform,
        created_at, updated_at, last_activity_at
      ) VALUES (${otherRoot}, ${userId}, ${otherOrganizationId}, NULL, 'workspace_root_6',
        ${otherWorkspaceId}, 'Other organization', 'cloud-agent-web', '2026-01-09', '2026-01-10',
        '2026-01-10')
    `);
    const unfiltered = await rpc.listCloudAgentWorkspaces({ kiloUserId: userId, limit: 1 });
    expect(unfiltered.items.map(item => item.workspaceId)).toEqual([otherWorkspaceId]);

    for (const [tenant, workspaces] of [
      [organizationId, [firstWorkspaceId]],
      [otherOrganizationId, [otherWorkspaceId]],
      [null, [secondWorkspaceId]],
    ] as const) {
      const page = await rpc.listTenantCloudAgentWorkspaces(tenant, {
        kiloUserId: userId,
        limit: 1,
      });
      expect(
        page.items.map(item => item.workspaceId),
        `${tenant}`
      ).toEqual(workspaces);
      expect(page.items.every(item => item.organizationId === tenant)).toBe(true);
      const roots = await rpc.listTenantCloudAgentRootSessions(tenant, {
        kiloUserId: userId,
        limit: 1,
      });
      expect(
        roots.items.map(item => item.organizationId),
        `${tenant}`
      ).toEqual([tenant]);
    }

    const lookup = (tenant?: string | null) =>
      tenant === undefined
        ? rpc.resolveCloudAgentRootSessionForKiloSession({
            kiloUserId: userId,
            kiloSessionId: otherRoot,
          })
        : rpc.resolveTenantCloudAgentRootSession(tenant, {
            kiloUserId: userId,
            kiloSessionId: otherRoot,
          });
    await expect(lookup()).resolves.toEqual({ cloudAgentSessionId: 'workspace_root_6' });
    await expect(lookup(otherOrganizationId)).resolves.toEqual({
      cloudAgentSessionId: 'workspace_root_6',
    });
    await expect(lookup(organizationId)).resolves.toBeNull();
    await expect(lookup(null)).resolves.toBeNull();
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('keeps the roots of a worktree ID shared by two tenants apart', async () => {
    const otherOrganizationId = '77777777-7777-4777-8777-777777777777';
    await client.db.execute(sql`
      INSERT INTO organizations (id, parent_organization_id, deleted_at)
      VALUES (${otherOrganizationId}, NULL, NULL)
    `);
    await client.db.execute(sql`
      INSERT INTO organization_memberships (id, organization_id, kilo_user_id, role)
      VALUES ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', ${otherOrganizationId}, ${userId}, 'member')
    `);
    // The newest roots of the first workspace's ID belong to the other organization.
    for (const [sessionId, updatedAt] of [
      ['ses_77777777777777777777777771', '2026-02-01'],
      ['ses_77777777777777777777777772', '2026-02-02'],
    ] as const) {
      await client.db.execute(sql`
        INSERT INTO cli_sessions_v2 (
          session_id, kilo_user_id, organization_id, parent_session_id,
          cloud_agent_session_id, cloud_agent_worktree_id, title, created_on_platform,
          created_at, updated_at, last_activity_at, status, cloud_agent_session_scope_id
        ) VALUES (${sessionId}, ${userId}, ${otherOrganizationId}, NULL, ${`workspace_${sessionId}`},
          ${firstWorkspaceId}, 'Other organization', 'cloud-agent-web', ${updatedAt}, ${updatedAt},
          ${updatedAt}, 'busy', ${`scope_${sessionId}`})
      `);
    }
    // Only organization A's worktree row exists, and its deletion has started.
    await client.db.execute(sql`
      UPDATE cloud_agent_worktrees
      SET deletion_started_at = '2026-02-03', version = 2,
          runtime_locations = '[{"sandboxId":"sandbox-1","provider":"cloudflare-containers"}]'::jsonb
      WHERE worktree_id = ${firstWorkspaceId}
    `);
    const status = (tenant: string) =>
      rpc.getCloudAgentWorkspaceStatus({
        kiloUserId: userId,
        workspaceId: firstWorkspaceId,
        authorizedWorkspace: { userId, organizationId: tenant, deletionState: 'active' },
      });
    await expect(status(otherOrganizationId)).resolves.toMatchObject({
      organizationId: otherOrganizationId,
      sandboxId: null,
      activeSessionCount: 2,
      deletion: { started: false, phase: 'not_started' },
    });
    await expect(status(organizationId)).resolves.toMatchObject({
      organizationId,
      sandboxId: 'sandbox-1',
      activeSessionCount: 0,
      deletion: { started: true },
    });

    for (const tenant of [organizationId, otherOrganizationId]) {
      const workspace = await rpc.getTenantCloudAgentWorkspace(tenant, {
        kiloUserId: userId,
        workspaceId: firstWorkspaceId,
        sessionLimit: 1,
      });
      expect(workspace?.organizationId, tenant).toBe(tenant);
      const sessions = [...(workspace?.sessions ?? [])];
      let cursor = workspace?.nextSessionCursor ?? null;
      while (cursor) {
        const page = await rpc.getTenantCloudAgentWorkspace(tenant, {
          kiloUserId: userId,
          workspaceId: firstWorkspaceId,
          sessionLimit: 1,
          sessionCursor: cursor,
        });
        sessions.push(...(page?.sessions ?? []));
        cursor = page?.nextSessionCursor ?? null;
      }
      expect(sessions.length, tenant).toBeGreaterThan(0);
      expect(
        sessions.every(session => session.organizationId === tenant),
        tenant
      ).toBe(true);

      const listed = await rpc.listTenantCloudAgentWorkspaces(tenant, {
        kiloUserId: userId,
        workspaceId: firstWorkspaceId,
      });
      expect(
        listed.items.flatMap(item => item.sessions).every(s => s.organizationId === tenant),
        tenant
      ).toBe(true);
    }
  });

  it('keeps a direct workspace lookup visible while its first chat attaches', async () => {
    const workspaceId = 'worktree_66666666-6666-4666-8666-666666666666';
    await client.db.execute(sql`
      INSERT INTO cloud_agent_worktrees (worktree_id, kilo_user_id, version, created_at, updated_at)
      VALUES (${workspaceId}, ${userId}, 2, now(), now())
    `);

    // Commit the first chat on another connection after PostgreSQL reads the rooted page.
    const execute = NodePgPreparedQuery.prototype.execute;
    let attached = false;
    const interleave = vi
      .spyOn(NodePgPreparedQuery.prototype, 'execute')
      .mockImplementation(async function (this: NodePgPreparedQuery<PreparedQueryConfig>, values) {
        const result = await execute.call(this, values);
        if (this.getQuery().sql.includes('group by "cli_sessions_v2"."cloud_agent_worktree_id"')) {
          await client.db.execute(sql`
            INSERT INTO cli_sessions_v2 (
              session_id, kilo_user_id, cloud_agent_session_id, cloud_agent_worktree_id,
              created_on_platform, created_at, updated_at
            ) VALUES (
              'ses_66666666666666666666666666', ${userId}, 'workspace_root_6', ${workspaceId},
              'cloud-agent-web', now(), now()
            )
          `);
          attached = true;
        }
        return result;
      });

    try {
      const workspace = await rpc.getCloudAgentWorkspace({ kiloUserId: userId, workspaceId });
      expect(attached).toBe(true);
      expect(workspace).toMatchObject({ workspaceId, sessions: [] });
    } finally {
      interleave.mockRestore();
    }

    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: userId, workspaceId })
    ).resolves.toMatchObject({
      workspaceId,
      sessions: [{ cloudAgentSessionId: 'workspace_root_6' }],
    });
  });

  it('lists version 2 zero-chat workspaces alongside chat-owned workspaces', async () => {
    const zeroChatId = 'worktree_88888888-8888-4888-8888-888888888888';
    const blankId = 'worktree_99999999-9999-4999-8999-999999999999';
    await client.db.execute(sql`
      INSERT INTO cloud_agent_worktrees (
        worktree_id, kilo_user_id, organization_id, name, git_url, git_branch,
        version, created_at, updated_at
      ) VALUES
        (${zeroChatId}, ${userId}, NULL, 'Zero chat', 'https://github.com/acme/zero',
         'kilo/zero', 2,
         '2026-02-01', '2026-02-02'),
        (${blankId}, ${userId}, NULL, 'Blank', NULL, NULL, 2, '2026-02-03', '2026-02-04')
    `);
    // A legacy worktree row without a chat is not a workspace-first sandbox and
    // must not appear in the catalog.
    const legacyId = 'worktree_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await client.db.execute(sql`
      INSERT INTO cloud_agent_worktrees (
        worktree_id, kilo_user_id, name, created_at, updated_at
      ) VALUES (${legacyId}, ${userId}, 'Legacy shell', '2026-02-05', '2026-02-06')
    `);

    const page = await rpc.listCloudAgentWorkspaces({ kiloUserId: userId });
    expect(page.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          workspaceId: zeroChatId,
          name: 'Zero chat',
          gitUrl: 'https://github.com/acme/zero',
          gitBranch: 'kilo/zero',
          profileId: null,
          deletionState: 'active',
          sessions: [],
          nextSessionCursor: null,
        }),
      ])
    );
    expect(page.items.map(item => item.workspaceId)).toEqual(
      expect.arrayContaining([zeroChatId, blankId])
    );
    expect(page.items.map(item => item.workspaceId)).not.toContain(legacyId);

    const firstPage = await rpc.listCloudAgentWorkspaces({ kiloUserId: userId, limit: 1 });
    expect(firstPage.items.map(item => item.workspaceId)).toEqual([blankId]);
    const secondPage = await rpc.listCloudAgentWorkspaces({
      kiloUserId: userId,
      limit: 1,
      cursor: firstPage.nextCursor!,
    });
    expect(secondPage.items.map(item => item.workspaceId)).toEqual([zeroChatId]);

    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: userId, workspaceId: zeroChatId })
    ).resolves.toMatchObject({ workspaceId: zeroChatId, sessions: [], deletionState: 'active' });
    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: otherUserId, workspaceId: zeroChatId })
    ).resolves.toBeNull();
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('paginates two workspaces whose timestamps differ below one millisecond', async () => {
    const earlierMicros = 'worktree_aaaaaaaa-1111-4111-8111-111111111111';
    const laterMicros = 'worktree_bbbbbbbb-2222-4222-8222-222222222222';
    await client.db.execute(sql`
      INSERT INTO cloud_agent_worktrees (
        worktree_id, kilo_user_id, name, version, created_at, updated_at
      ) VALUES
        (${earlierMicros}, ${userId}, 'Earlier micros', 2,
         '2026-03-01 00:00:00.000100+00', '2026-03-01 00:00:00.000100+00'),
        (${laterMicros}, ${userId}, 'Later micros', 2,
         '2026-03-01 00:00:00.000900+00', '2026-03-01 00:00:00.000900+00')
    `);

    const first = await rpc.listCloudAgentWorkspaces({
      kiloUserId: userId,
      limit: 1,
    });
    expect(first.items.map(item => item.workspaceId)).toEqual([laterMicros]);
    const second = await rpc.listCloudAgentWorkspaces({
      kiloUserId: userId,
      limit: 1,
      cursor: first.nextCursor!,
    });
    expect(second.items.map(item => item.workspaceId)).toEqual([earlierMicros]);
  });

  it('excludes organization workspaces when the caller service account is suspended or soft-deleted', async () => {
    await client.db.execute(sql`
      INSERT INTO organization_service_accounts (organization_id, kilo_user_id, name, status)
      VALUES (${organizationId}, ${userId}, 'Catalog bot', 'active')
    `);

    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: userId, workspaceId: firstWorkspaceId })
    ).resolves.toMatchObject({ workspaceId: firstWorkspaceId });
    expect(
      (await rpc.listCloudAgentWorkspaces({ kiloUserId: userId })).items.map(
        item => item.workspaceId
      )
    ).toContain(firstWorkspaceId);

    await client.db.execute(sql`
      UPDATE organization_service_accounts
      SET status = 'suspended'
      WHERE organization_id = ${organizationId} AND kilo_user_id = ${userId}
    `);
    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: userId, workspaceId: firstWorkspaceId })
    ).resolves.toBeNull();
    expect(
      (await rpc.listCloudAgentWorkspaces({ kiloUserId: userId })).items.map(
        item => item.workspaceId
      )
    ).toEqual([secondWorkspaceId]);

    await client.db.execute(sql`
      UPDATE organization_service_accounts
      SET status = 'active', deleted_at = now()
      WHERE organization_id = ${organizationId} AND kilo_user_id = ${userId}
    `);
    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: userId, workspaceId: firstWorkspaceId })
    ).resolves.toBeNull();
    expect(
      (await rpc.listCloudAgentWorkspaces({ kiloUserId: userId })).items.map(
        item => item.workspaceId
      )
    ).toEqual([secondWorkspaceId]);
  });
});
