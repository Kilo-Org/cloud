import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createDrizzleClient } from '@kilocode/db/client';
import { cli_sessions_v2, cloud_agent_worktrees, kilocode_users } from '@kilocode/db/schema';
import { listHostedRootSessions } from '../../src/session-sync-root-sessions.js';
import type { Env } from '../../src/types.js';

const connectionString = process.env.POSTGRES_URL;
if (!connectionString) throw new Error('Set POSTGRES_URL to the isolated local test database');
const client = createDrizzleClient({ connectionString, ssl: false });
const userId = `oauth/root-sessions-${randomUUID()}`;
const worktreeId = `worktree_${randomUUID()}`;
const chat = vi.hoisted(() => ({ sessionId: '', cloudAgentSessionId: '' }));

vi.mock('@kilocode/worker-utils/sts-sender', () => ({
  readStsToken: async () => ({ kind: 'token', token: 'summary-token' }),
}));
vi.mock('@kilocode/worker-utils/session-sync-internal-client', () => ({
  createSessionSyncInternalClient: () => ({
    listSessionSummaries: async (id: string) => ({
      ok: true,
      value: {
        summaries: [
          {
            sessionID: chat.sessionId,
            tenant: { type: 'user', id },
            title: 'Hosted chat',
            status: 'idle',
            statusUpdatedAt: null,
            createdAt: 1,
            updatedAt: 2,
            lastActivityAt: 2,
            cloudAgentSessionId: chat.cloudAgentSessionId,
            createdOnPlatform: 'cloud-agent-web',
          },
        ],
        nextCursor: null,
      },
    }),
  }),
}));

beforeAll(async () => {
  chat.sessionId = `ses_${randomUUID().replace(/-/g, '').slice(0, 26)}`;
  chat.cloudAgentSessionId = `workspace_${randomUUID()}`;
  await client.db.insert(kilocode_users).values({
    id: userId,
    google_user_email: `${randomUUID()}@example.test`,
    google_user_name: 'Root sessions fixture',
    google_user_image_url: '',
    stripe_customer_id: '',
  });
  await client.db.insert(cloud_agent_worktrees).values([
    {
      worktree_id: worktreeId,
      kilo_user_id: userId,
      session_manifest: [{ ...chat, createdAt: new Date().toISOString() }],
    },
    {
      worktree_id: `worktree_${randomUUID()}`,
      kilo_user_id: userId,
      session_manifest: sql`'{"not":"an array"}'::jsonb`,
    },
    {
      worktree_id: `worktree_${randomUUID()}`,
      kilo_user_id: userId,
      session_manifest: sql`'"scalar"'::jsonb`,
    },
  ]);
});

afterAll(async () => {
  await client.db
    .delete(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.kilo_user_id, userId));
  await client.db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  await client.pool.end();
});

it('places a listed session while another workspace has a malformed manifest', async () => {
  const env = {
    SESSION_SYNC: { fetch: async () => Response.json({}) },
    // The read refuses to start without the binding; `readStsToken` is mocked above.
    STS: { mintTokens: async () => ({ status: 'unavailable' }) },
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    HYPERDRIVE: { connectionString },
  } as unknown as Env;

  const page = await listHostedRootSessions(env, undefined, { userId, organizationId: null });

  expect(page?.items).toEqual([
    expect.objectContaining({ kiloSessionId: chat.sessionId, workspaceId: worktreeId }),
  ]);

  const legacyUserId = `oauth/legacy-roots-${randomUUID()}`;
  const prefix = randomUUID().replace(/-/g, '').slice(0, 24);
  const highestSessionId = `ses_${prefix}03`;
  const middleSessionId = `ses_${prefix}02`;
  const lowestSessionId = `ses_${prefix}01`;
  await client.db.insert(kilocode_users).values({
    id: legacyUserId,
    google_user_email: `${randomUUID()}@example.test`,
    google_user_name: 'Legacy root sessions fixture',
    google_user_image_url: '',
    stripe_customer_id: '',
  });
  await client.db.insert(cli_sessions_v2).values([
    {
      session_id: middleSessionId,
      kilo_user_id: legacyUserId,
      cloud_agent_session_id: `workspace_${randomUUID()}`,
      created_on_platform: 'cloud-agent-web',
      updated_at: '2030-01-01T00:00:00.100002+00',
    },
    {
      session_id: lowestSessionId,
      kilo_user_id: legacyUserId,
      cloud_agent_session_id: `workspace_${randomUUID()}`,
      created_on_platform: 'cloud-agent-web',
      updated_at: '2030-01-01T00:00:00.100001+00',
    },
    {
      session_id: highestSessionId,
      kilo_user_id: legacyUserId,
      cloud_agent_session_id: `workspace_${randomUUID()}`,
      created_on_platform: 'cloud-agent-web',
      updated_at: '2030-01-01T00:00:00.100000+00',
    },
  ]);
  try {
    const first = await listHostedRootSessions(env, undefined, {
      userId: legacyUserId,
      organizationId: null,
      limit: 1,
    });
    expect(first?.items.map(item => item.kiloSessionId)).toEqual([highestSessionId]);
    expect(first?.nextCursor).not.toBeNull();

    const second = await listHostedRootSessions(env, undefined, {
      userId: legacyUserId,
      organizationId: null,
      limit: 1,
      cursor: first?.nextCursor ?? undefined,
    });
    expect(second?.items.map(item => item.kiloSessionId)).toEqual([middleSessionId]);
    expect(second?.nextCursor).not.toBeNull();

    const third = await listHostedRootSessions(env, undefined, {
      userId: legacyUserId,
      organizationId: null,
      limit: 1,
      cursor: second?.nextCursor ?? undefined,
    });
    expect(third?.items.map(item => item.kiloSessionId)).toEqual([lowestSessionId]);
  } finally {
    await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, legacyUserId));
    await client.db.delete(kilocode_users).where(eq(kilocode_users.id, legacyUserId));
  }
});
