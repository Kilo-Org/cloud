import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import { eq } from 'drizzle-orm';
import { cli_sessions_v2, cloud_agent_worktrees, kilocode_users } from '@kilocode/db/schema';
import {
  firstWorktreeSessionId,
  registerCloudAgentWorkspace,
} from '@kilocode/worker-utils/cloud-agent-worktree-db';
import { createHostedSessionOwnership } from '../../src/persistence/hosted-session-ownership.js';

const connectionString = process.env.POSTGRES_URL;
if (
  !connectionString ||
  !['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)
) {
  throw new Error('Hosted session ownership tests require a migrated local test database');
}

const userId = `oauth/ownership-${randomUUID()}`;
let client: DrizzleClient;

beforeAll(async () => {
  client = createDrizzleClient({ connectionString, poolConfig: { max: 4 }, ssl: false });
  await client.db.insert(kilocode_users).values({
    id: userId,
    google_user_email: `${randomUUID()}@example.test`,
    google_user_name: 'Ownership fixture',
    google_user_image_url: '',
    stripe_customer_id: '',
  });
});

afterAll(async () => {
  if (!client) return;
  await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, userId));
  await client.db
    .delete(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.kilo_user_id, userId));
  await client.db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  await client.pool.end();
});

const kiloId = () => `ses_${randomUUID().replaceAll('-', '').slice(0, 26)}`;
const workspaceId = () => `workspace_${randomUUID()}`;

async function registerWorkspace(): Promise<string> {
  const worktreeId = `worktree_${randomUUID()}`;
  const result = await registerCloudAgentWorkspace(client.db, {
    worktreeId,
    kiloUserId: userId,
    sandboxId: 'ses-ownership',
    sandboxProvider: 'cloudflare-containers',
  });
  if (result.status !== 'ready') throw new Error(`workspace registration ${result.status}`);
  return worktreeId;
}

function ownershipParams(worktreeId: string, sessionId: string, proposedId: string) {
  return {
    sessionId,
    kiloUserId: userId,
    cloudAgentSessionId: proposedId,
    cloudAgentWorktreeId: worktreeId as `worktree_${string}`,
    cloudAgentWorktreeLocation: {
      sandboxId: 'ses-ownership',
      provider: 'cloudflare-containers' as const,
    },
    createdOnPlatform: 'sandbox-v1',
  };
}

async function readManifest(worktreeId: string) {
  const [row] = await client.db
    .select({ sessionManifest: cloud_agent_worktrees.session_manifest })
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, worktreeId));
  return row?.sessionManifest as
    | Array<{ sessionId: string; cloudAgentSessionId: string; createdAt: string }>
    | undefined;
}

describe('Sandbox v1 chat ownership selection', () => {
  it('gives two concurrent creates distinct ids and exactly one anchor', async () => {
    const worktreeId = await registerWorkspace();
    const anchor = firstWorktreeSessionId(worktreeId);
    const firstSession = kiloId();
    const secondSession = kiloId();
    const firstProposed = workspaceId();
    const secondProposed = workspaceId();

    const results = await Promise.all([
      createHostedSessionOwnership(
        client.db,
        ownershipParams(worktreeId, firstSession, firstProposed),
        { preferWorkspaceAnchor: true }
      ),
      createHostedSessionOwnership(
        client.db,
        ownershipParams(worktreeId, secondSession, secondProposed),
        { preferWorkspaceAnchor: true }
      ),
    ]);
    expect(results.map(result => result.status)).toEqual(['ready', 'ready']);
    const ids = results.map(result =>
      result.status === 'ready' || result.status === 'replayed' ? result.cloudAgentSessionId : ''
    );
    expect(new Set(ids).size).toBe(2);
    expect(ids.filter(id => id === anchor)).toHaveLength(1);

    const manifest = await readManifest(worktreeId);
    expect(manifest).toHaveLength(2);
    const bySession = new Map(manifest?.map(entry => [entry.sessionId, entry.cloudAgentSessionId]));
    expect(bySession.get(firstSession)).toBe(ids[0]);
    expect(bySession.get(secondSession)).toBe(ids[1]);
  });

  it('reuses the exact stored binding of a pre-cutover anchor from the retired row', async () => {
    const worktreeId = await registerWorkspace();
    const anchor = firstWorktreeSessionId(worktreeId);
    const sessionId = kiloId();
    await client.db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: userId,
      cloud_agent_session_id: anchor,
      cloud_agent_worktree_id: worktreeId,
      organization_id: null,
      created_on_platform: 'sandbox-v1',
    });

    await expect(
      createHostedSessionOwnership(
        client.db,
        ownershipParams(worktreeId, sessionId, workspaceId()),
        { preferWorkspaceAnchor: false }
      )
    ).resolves.toEqual({ status: 'ready', cloudAgentSessionId: anchor });
    expect(await readManifest(worktreeId)).toMatchObject([
      { sessionId, cloudAgentSessionId: anchor },
    ]);
  });

  it('reuses a manifest binding for a reclaim and keeps the conflict answer for other callers', async () => {
    const worktreeId = await registerWorkspace();
    const sessionId = kiloId();
    const stored = workspaceId();
    await expect(
      createHostedSessionOwnership(client.db, ownershipParams(worktreeId, sessionId, stored), {
        preferWorkspaceAnchor: false,
      })
    ).resolves.toEqual({ status: 'ready', cloudAgentSessionId: stored });

    await expect(
      createHostedSessionOwnership(
        client.db,
        ownershipParams(worktreeId, sessionId, workspaceId()),
        { preferWorkspaceAnchor: false }
      )
    ).resolves.toEqual({ status: 'replayed', cloudAgentSessionId: stored });

    await expect(
      createHostedSessionOwnership(client.db, ownershipParams(worktreeId, sessionId, workspaceId()))
    ).resolves.toEqual({ status: 'rejected', code: 'destination_conflict' });
  });
});
