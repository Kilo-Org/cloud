import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createDrizzleClient } from '@kilocode/db/client';
import { cloud_agent_worktrees, kilocode_users } from '@kilocode/db/schema';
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
});
