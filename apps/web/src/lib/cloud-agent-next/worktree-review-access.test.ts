import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from '@jest/globals';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  organization_memberships,
  organizations,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { assertSessionWorktree } from './worktree-review-access';

const USER_ID = 'oauth/github|worktree-review-owner';
let user: User;

function manifestSessionId() {
  return `ses_${randomUUID().replaceAll('-', '').slice(0, 26)}`;
}

beforeAll(async () => {
  user = await insertTestUser({ id: USER_ID, is_admin: false });
  expect(user.id).toBe(USER_ID);
});

async function fixture(
  options: {
    manifestTarget?: boolean;
    manifestOther?: boolean;
    legacy?: boolean;
    workspace?: boolean;
    organizationId?: string | null;
    deletionStartedAt?: string;
    deletionCompletedAt?: string;
  } = {}
) {
  const worktreeId = `worktree_${randomUUID()}`;
  const kiloSessionId = manifestSessionId();
  const cloudAgentSessionId = `workspace_${randomUUID()}`;
  const organizationId = options.organizationId ?? null;
  const createdAt = new Date(Date.UTC(2026, 0, 1)).toISOString();
  if (options.workspace !== false) {
    const manifest = [
      ...(options.manifestTarget
        ? [{ sessionId: kiloSessionId, cloudAgentSessionId, createdAt }]
        : []),
      ...(options.manifestOther
        ? [
            {
              sessionId: manifestSessionId(),
              cloudAgentSessionId: `workspace_${randomUUID()}`,
              createdAt,
            },
          ]
        : []),
    ];
    const deletionStartedAt = options.deletionStartedAt ?? options.deletionCompletedAt;
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      organization_id: organizationId,
      session_manifest: manifest,
      ...(deletionStartedAt === undefined ? {} : { deletion_started_at: deletionStartedAt }),
      ...(options.deletionCompletedAt === undefined
        ? {}
        : { deletion_completed_at: options.deletionCompletedAt }),
    });
  }
  if (options.legacy) {
    await db.insert(cli_sessions_v2).values({
      session_id: kiloSessionId,
      cloud_agent_session_id: cloudAgentSessionId,
      cloud_agent_worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      organization_id: organizationId,
    });
  }
  return {
    input: { kiloSessionId, cloudAgentSessionId, expectedWorktreeId: worktreeId },
    worktreeId,
    kiloSessionId,
    cloudAgentSessionId,
  };
}

describe('assertSessionWorktree', () => {
  it('accepts a manifest member without a legacy session row', async () => {
    const { input } = await fixture({ manifestTarget: true });

    await expect(assertSessionWorktree(db, input)).resolves.toBeUndefined();
  });

  it('rejects a session id paired with another manifest entry runtime id', async () => {
    const worktreeId = `worktree_${randomUUID()}`;
    const kiloSessionId = manifestSessionId();
    const otherKiloSessionId = manifestSessionId();
    const cloudAgentSessionId = `workspace_${randomUUID()}`;
    const otherCloudAgentSessionId = `workspace_${randomUUID()}`;
    const createdAt = new Date(Date.UTC(2026, 0, 1)).toISOString();
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      session_manifest: [
        { sessionId: kiloSessionId, cloudAgentSessionId: otherCloudAgentSessionId, createdAt },
        { sessionId: otherKiloSessionId, cloudAgentSessionId, createdAt },
      ],
    });

    await expect(
      assertSessionWorktree(db, {
        kiloSessionId,
        cloudAgentSessionId,
        expectedWorktreeId: worktreeId,
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('accepts a pre-manifest legacy root beside a partially backfilled manifest', async () => {
    const { input } = await fixture({ manifestOther: true, legacy: true });

    await expect(assertSessionWorktree(db, input)).resolves.toBeUndefined();
  });

  it('rejects a legacy row whose session the manifest carries under another runtime id', async () => {
    const worktreeId = `worktree_${randomUUID()}`;
    const kiloSessionId = manifestSessionId();
    const cloudAgentSessionId = `workspace_${randomUUID()}`;
    const manifestCloudAgentSessionId = `workspace_${randomUUID()}`;
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      session_manifest: [
        {
          sessionId: kiloSessionId,
          cloudAgentSessionId: manifestCloudAgentSessionId,
          createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        },
      ],
    });
    await db.insert(cli_sessions_v2).values({
      session_id: kiloSessionId,
      cloud_agent_session_id: cloudAgentSessionId,
      cloud_agent_worktree_id: worktreeId,
      kilo_user_id: USER_ID,
    });

    await expect(
      assertSessionWorktree(db, {
        kiloSessionId,
        cloudAgentSessionId,
        expectedWorktreeId: worktreeId,
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('falls back to the legacy row when a manifest entry fails the strict stored schema', async () => {
    const worktreeId = `worktree_${randomUUID()}`;
    const kiloSessionId = manifestSessionId();
    const cloudAgentSessionId = `workspace_${randomUUID()}`;
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      session_manifest: [{ sessionId: kiloSessionId, cloudAgentSessionId }] as never,
    });
    await db.insert(cli_sessions_v2).values({
      session_id: kiloSessionId,
      cloud_agent_session_id: cloudAgentSessionId,
      cloud_agent_worktree_id: worktreeId,
      kilo_user_id: USER_ID,
    });

    await expect(
      assertSessionWorktree(db, {
        kiloSessionId,
        cloudAgentSessionId,
        expectedWorktreeId: worktreeId,
      })
    ).resolves.toBeUndefined();
  });

  it('keeps valid manifest membership beside a legacy-id manifest entry', async () => {
    const worktreeId = `worktree_${randomUUID()}`;
    const kiloSessionId = manifestSessionId();
    const cloudAgentSessionId = `workspace_${randomUUID()}`;
    const legacyKiloSessionId = `ses_${randomUUID()}`;
    const legacyCloudAgentSessionId = `legacy_${randomUUID()}`;
    const createdAt = new Date(Date.UTC(2026, 0, 1)).toISOString();
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      session_manifest: [
        { sessionId: kiloSessionId, cloudAgentSessionId, createdAt },
        {
          sessionId: legacyKiloSessionId,
          cloudAgentSessionId: legacyCloudAgentSessionId,
          createdAt,
        },
      ],
    });
    await db.insert(cli_sessions_v2).values({
      session_id: legacyKiloSessionId,
      cloud_agent_session_id: legacyCloudAgentSessionId,
      cloud_agent_worktree_id: worktreeId,
      kilo_user_id: USER_ID,
    });

    await expect(
      assertSessionWorktree(db, {
        kiloSessionId,
        cloudAgentSessionId,
        expectedWorktreeId: worktreeId,
      })
    ).resolves.toBeUndefined();
    await expect(
      assertSessionWorktree(db, {
        kiloSessionId: legacyKiloSessionId,
        cloudAgentSessionId: legacyCloudAgentSessionId,
        expectedWorktreeId: worktreeId,
      })
    ).resolves.toBeUndefined();
  });

  it.each([
    ['deletion_started_at', { deletionStartedAt: new Date().toISOString() }],
    ['deletion_completed_at', { deletionCompletedAt: new Date().toISOString() }],
  ] as const)(
    'rejects a workspace with %s even when a legacy row matches',
    async (_field, deletion) => {
      const { input } = await fixture({ legacy: true, ...deletion });

      await expect(assertSessionWorktree(db, input)).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });
    }
  );

  it('rejects a deleted workspace even when its manifest still names the chat', async () => {
    const { input } = await fixture({
      manifestTarget: true,
      deletionStartedAt: new Date().toISOString(),
    });

    await expect(assertSessionWorktree(db, input)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  });

  it('falls back to a legacy root row when the workspace manifest is empty', async () => {
    const { input } = await fixture({ legacy: true });

    await expect(assertSessionWorktree(db, input)).resolves.toBeUndefined();
  });

  it('falls back to a legacy row when the workspace row predates the registry', async () => {
    const { input } = await fixture({ workspace: false, legacy: true });

    await expect(assertSessionWorktree(db, input)).resolves.toBeUndefined();
  });

  it('requires active organization access on the legacy fallback path', async () => {
    const organizationId = randomUUID();
    await db.insert(organizations).values({
      id: organizationId,
      name: 'Synthetic review organization',
      created_by_kilo_user_id: USER_ID,
    });
    const { input } = await fixture({
      workspace: false,
      legacy: true,
      organizationId,
    });

    await expect(assertSessionWorktree(db, input)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await db.insert(organization_memberships).values({
      organization_id: organizationId,
      kilo_user_id: USER_ID,
      role: 'member',
    });
    await expect(assertSessionWorktree(db, input)).resolves.toBeUndefined();
  });
});
