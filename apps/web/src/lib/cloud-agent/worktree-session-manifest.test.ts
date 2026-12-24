import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from '@jest/globals';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import {
  findWorkspaceChatPlacement,
  findWorkspaceRootMemberships,
  workspaceOpenTabOrderSql,
} from './worktree-session-manifest';

const USER_ID = 'oauth/github|worktree-session-manifest-placement';

function manifestSessionId() {
  return `ses_${randomUUID().replaceAll('-', '').slice(0, 26)}`;
}

beforeAll(async () => {
  await insertTestUser({ id: USER_ID, is_admin: false });
});

describe('workspace chat placement', () => {
  it('reports the complete manifest when resolving a runtime id', async () => {
    const worktreeId = `worktree_${randomUUID()}`;
    const sessionId = manifestSessionId();
    const cloudAgentSessionId = `workspace_${randomUUID()}`;
    const manifest = [
      {
        sessionId,
        cloudAgentSessionId,
        createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
      },
      {
        sessionId: manifestSessionId(),
        cloudAgentSessionId: `workspace_${randomUUID()}`,
        createdAt: new Date(Date.UTC(2026, 0, 2)).toISOString(),
      },
    ];
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      session_manifest: manifest,
    });

    await expect(
      findWorkspaceChatPlacement(
        db,
        { userId: USER_ID, organizationId: null },
        { cloudAgentSessionId }
      )
    ).resolves.toMatchObject({
      worktreeId,
      sessionId,
      cloudAgentSessionId,
      organizationId: null,
      source: 'manifest',
      manifest,
    });
  });

  it('keeps valid manifest members beside a legacy-id manifest entry', async () => {
    const worktreeId = `worktree_${randomUUID()}`;
    const sessionId = manifestSessionId();
    const cloudAgentSessionId = `workspace_${randomUUID()}`;
    const legacyManifestSessionId = `ses_${randomUUID()}`;
    const legacyManifestCloudAgentSessionId = `legacy_${randomUUID()}`;
    const createdAt = new Date(Date.UTC(2026, 0, 1)).toISOString();
    const validEntry = { sessionId, cloudAgentSessionId, createdAt };
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      session_manifest: [
        validEntry,
        {
          sessionId: legacyManifestSessionId,
          cloudAgentSessionId: legacyManifestCloudAgentSessionId,
          createdAt,
        },
      ],
    });
    await db.insert(cli_sessions_v2).values({
      session_id: legacyManifestSessionId,
      cloud_agent_session_id: legacyManifestCloudAgentSessionId,
      cloud_agent_worktree_id: worktreeId,
      kilo_user_id: USER_ID,
    });

    await expect(
      findWorkspaceChatPlacement(db, { userId: USER_ID, organizationId: null }, { sessionId })
    ).resolves.toMatchObject({
      worktreeId,
      sessionId,
      cloudAgentSessionId,
      source: 'manifest',
      manifest: [validEntry],
    });
    await expect(
      findWorkspaceChatPlacement(
        db,
        { userId: USER_ID, organizationId: null },
        { cloudAgentSessionId }
      )
    ).resolves.toMatchObject({
      worktreeId,
      sessionId,
      cloudAgentSessionId,
      source: 'manifest',
      manifest: [validEntry],
    });
    await expect(
      findWorkspaceChatPlacement(
        db,
        { userId: USER_ID, organizationId: null },
        { sessionId: legacyManifestSessionId }
      )
    ).resolves.toMatchObject({
      worktreeId,
      sessionId: legacyManifestSessionId,
      cloudAgentSessionId: legacyManifestCloudAgentSessionId,
      source: 'legacy',
      manifest: [],
    });
    const memberships = await findWorkspaceRootMemberships(
      db,
      { userId: USER_ID, organizationId: null },
      [sessionId, legacyManifestSessionId]
    );
    expect(memberships.get(sessionId)).toBe(worktreeId);
    expect(memberships.get(legacyManifestSessionId)).toBe(worktreeId);
  });

  it('places a pre-manifest legacy chat beside a manifest and lists it in memberships', async () => {
    const worktreeId = `worktree_${randomUUID()}`;
    const manifestSessionIdValue = manifestSessionId();
    const legacySessionId = `ses_${randomUUID()}`;
    const legacyCloudAgentSessionId = `workspace_${randomUUID()}`;
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      session_manifest: [
        {
          sessionId: manifestSessionIdValue,
          cloudAgentSessionId: `workspace_${randomUUID()}`,
          createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        },
      ],
    });
    await db.insert(cli_sessions_v2).values({
      session_id: legacySessionId,
      cloud_agent_session_id: legacyCloudAgentSessionId,
      cloud_agent_worktree_id: worktreeId,
      kilo_user_id: USER_ID,
    });

    await expect(
      findWorkspaceChatPlacement(
        db,
        { userId: USER_ID, organizationId: null },
        { sessionId: legacySessionId }
      )
    ).resolves.toMatchObject({
      worktreeId,
      sessionId: legacySessionId,
      cloudAgentSessionId: legacyCloudAgentSessionId,
      source: 'legacy',
      manifest: [],
    });
    const memberships = await findWorkspaceRootMemberships(
      db,
      { userId: USER_ID, organizationId: null },
      [manifestSessionIdValue, legacySessionId]
    );
    expect(memberships.get(manifestSessionIdValue)).toBe(worktreeId);
    expect(memberships.get(legacySessionId)).toBe(worktreeId);
  });

  it('orders legacy chats after valid manifest entries despite earlier invalid entries', async () => {
    const worktreeId = `worktree_${randomUUID()}`;
    const validSessionId = manifestSessionId();
    const legacySessionId = `ses_${randomUUID()}`;
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      session_manifest: [
        { sessionId: 'legacy-shape', cloudAgentSessionId: 'x' },
        {
          sessionId: validSessionId,
          cloudAgentSessionId: `workspace_${randomUUID()}`,
          createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        },
        { sessionId: 'another-legacy-shape', cloudAgentSessionId: 'y' },
      ] as never,
    });
    await db.insert(cli_sessions_v2).values({
      session_id: legacySessionId,
      cloud_agent_session_id: `workspace_${randomUUID()}`,
      cloud_agent_worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      created_at: new Date(Date.UTC(2026, 0, 2)).toISOString(),
    });

    const [row] = await db
      .select({
        order: workspaceOpenTabOrderSql({ userId: USER_ID, organizationId: null }),
      })
      .from(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.worktree_id, worktreeId));
    expect(row?.order).toEqual([validSessionId, legacySessionId]);
  });

  it('ignores malformed manifest timestamps when ordering legacy chats', async () => {
    const worktreeId = `worktree_${randomUUID()}`;
    const validSessionId = manifestSessionId();
    const legacySessionId = `ses_${randomUUID()}`;
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      session_manifest: [
        {
          sessionId: manifestSessionId(),
          cloudAgentSessionId: `workspace_${randomUUID()}`,
          createdAt: 'not-a-timestamp',
        },
        {
          sessionId: manifestSessionId(),
          cloudAgentSessionId: `workspace_${randomUUID()}`,
          createdAt: 1_700_000_000_000,
        },
        {
          sessionId: validSessionId,
          cloudAgentSessionId: `workspace_${randomUUID()}`,
          createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        },
      ] as never,
    });
    await db.insert(cli_sessions_v2).values({
      session_id: legacySessionId,
      cloud_agent_session_id: `workspace_${randomUUID()}`,
      cloud_agent_worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      created_at: new Date(Date.UTC(2026, 0, 2)).toISOString(),
    });

    const [row] = await db
      .select({
        order: workspaceOpenTabOrderSql({ userId: USER_ID, organizationId: null }),
      })
      .from(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.worktree_id, worktreeId));
    expect(row?.order).toEqual([validSessionId, legacySessionId]);
  });
});
