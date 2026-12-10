/**
 * A rejection of a pending interaction is rendered as prompt text, so a rejection whose turn
 * already settled becomes a new billable turn. The reject route must keep a live rejection
 * available after the workspace's compute entitlement ends, but require that entitlement before
 * a rejection queues a continuation. The Session DO, the balance endpoint and the model catalogue
 * boundary are stubbed; the chat row, the workspace row and the answer admission are real.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { createDrizzleClient } from '@kilocode/db/client';
import { cli_sessions_v2, cloud_agent_worktrees, kilocode_users } from '@kilocode/db/schema';
import type { WorkspaceSpecRecord } from '../../src/control-plane/sandbox/workspace-spec.js';
import type { HonoContext } from '../../src/hono-context.js';
import type { Env } from '../../src/types.js';
import type { V1Auth } from '../../src/v1/auth.js';
import { registerV1Routes } from '../../src/v1/routes.js';

vi.mock('../../src/v1/auth.js', () => ({ authenticateV1: async () => auth }));

const connectionString = process.env.POSTGRES_URL;
if (
  !connectionString ||
  !['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)
) {
  throw new Error('Sandbox interaction tests require a migrated local test database');
}
const client = createDrizzleClient({ connectionString, ssl: false });
const userId = `oauth/reject-continuation-${randomUUID()}`;
const worktreeId = `worktree_${randomUUID()}`;
const kiloSessionId = `ses_${randomUUID().replace(/-/g, '').slice(0, 26)}`;
const cloudAgentSessionId = `workspace_${randomUUID()}`;
const authToken = 'worker-internal-test-bearer';
const auth = {
  principal: { userId, orgId: null },
  token: authToken,
} as V1Auth;

const CONTINUATION = {
  messageId: 'msg-reject-continuation',
  turn: { type: 'prompt' as const, prompt: 'Reject the pending request.' },
  agent: { mode: 'code', model: 'kilo/anthropic/claude-sonnet-4' },
};

type SessionStub = {
  getMetadata: () => Promise<unknown>;
  getPendingInteractions: () => Promise<{ questions: unknown[]; permissions: unknown[] }>;
  answer: ReturnType<typeof vi.fn>;
  admitAnswerContinuation: ReturnType<typeof vi.fn>;
};

let session: SessionStub;
let workspace: WorkspaceSpecRecord;
let recorded: string[] = [];
let workspaceLookups = 0;
let balanceResponse: 'ok' | 'error' = 'ok';

function sessionMetadata() {
  return {
    metadataSchemaVersion: 2,
    identity: { sessionId: cloudAgentSessionId, userId },
    auth: {},
    agent: { model: 'kilo/anthropic/claude-sonnet-4' },
    lifecycle: { version: 1, timestamp: 1 },
  };
}

function resetSession(): void {
  session = {
    getMetadata: async () => sessionMetadata(),
    getPendingInteractions: async () => ({ questions: [{ id: 'q-1' }], permissions: [] }),
    answer: vi.fn(async () => ({ result: 'continuation', intent: CONTINUATION })),
    admitAnswerContinuation: vi.fn(async () => 'sent'),
  };
}

function workspaceRecord(providerBinding: unknown): WorkspaceSpecRecord {
  return {
    workspaceId: worktreeId,
    contract: 'sandbox_v1',
    harness: 'kilo2',
    origin: 'sandbox-v1',
    idleTimeoutMs: null,
    spec: {
      mode: 'blank',
      directory: '/workspace',
      owner: { userId, orgId: null },
      provider: 'kilo-managed',
      providerBinding,
      allocation: 'cloudflare-containers-standard-3',
      payer: { type: 'user', id: userId },
      placement: {},
      repositories: [],
      environment: null,
      environmentSetupCommandCount: 0,
      environmentId: null,
      profileId: null,
      label: null,
      idleTimeoutMs: null,
    },
    prepareSpecJson: null,
    specRevision: 1,
    desiredState: 'ready',
    allocationGeneration: 'generation-1',
    prepareAttempt: 1,
    prepareDeadlineAt: null,
    readyGeneration: 'generation-1',
    setupExecutedGeneration: 'generation-1',
    lastError: null,
    updatedAt: 1,
  };
}

function env(options: { rollout?: boolean } = {}): Env {
  return {
    HYPERDRIVE: { connectionString },
    KILOCODE_BACKEND_BASE_URL: 'https://backend.test',
    SANDBOX_V1_ENABLED_IDS: options.rollout === false ? '' : userId,
    SANDBOX_V1_MANAGED_COMPUTE_IDS: userId,
    SANDBOX_SESSION: {
      idFromName: (name: string) => name,
      get: () => session,
    },
    SANDBOX_CONTROL: {
      getByName: () => ({
        getV1WorkspaceSummary: async () => {
          workspaceLookups += 1;
          return { workspace, status: 'active' };
        },
      }),
    },
  } as unknown as Env;
}

const app = new Hono<HonoContext>();
registerV1Routes(app);
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} };

function reject(options: { rollout?: boolean } = {}) {
  return app.request(
    `https://example.test/v1/chats/${cloudAgentSessionId}/interactions/q-1/reject`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    env(options),
    ctx
  );
}

const balanceReads = () => recorded.filter(url => new URL(url).pathname.endsWith('/balance'));

beforeAll(async () => {
  await client.db.insert(kilocode_users).values({
    id: userId,
    google_user_email: `${randomUUID()}@example.test`,
    google_user_name: 'Reject continuation fixture',
    google_user_image_url: '',
    stripe_customer_id: '',
  });
  await client.db.insert(cloud_agent_worktrees).values({
    worktree_id: worktreeId,
    version: 2,
    kilo_user_id: userId,
    created_at: new Date().toISOString(),
  });
  await client.db.insert(cli_sessions_v2).values({
    session_id: kiloSessionId,
    kilo_user_id: userId,
    cloud_agent_session_id: cloudAgentSessionId,
    cloud_agent_session_scope_id: cloudAgentSessionId,
    cloud_agent_worktree_id: worktreeId,
    created_on_platform: 'sandbox-v1',
  });
  vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    recorded.push(request.url);
    const pathname = new URL(request.url).pathname;
    if (pathname.endsWith('/models/validate')) return Response.json({ valid: true });
    if (pathname.endsWith('/balance')) {
      return balanceResponse === 'ok'
        ? Response.json({ balance: 12, isDepleted: false })
        : new Response('unavailable', { status: 500 });
    }
    throw new Error(`Unexpected outbound request ${request.method} ${request.url}`);
  }) as typeof fetch);
});

beforeEach(async () => {
  resetSession();
  workspace = workspaceRecord({ kind: 'cloudflare-containers' });
  recorded = [];
  workspaceLookups = 0;
  balanceResponse = 'ok';
  await client.db
    .update(kilocode_users)
    .set({ blocked_at: null, blocked_reason: null })
    .where(eq(kilocode_users.id, userId));
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, userId));
  await client.db
    .delete(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.kilo_user_id, userId));
  await client.db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  await client.pool.end();
});

it('keeps a live rejection available with no rollout, a blocked account, or a workspace lookup', async () => {
  await client.db
    .update(kilocode_users)
    .set({ blocked_reason: 'fixture' })
    .where(eq(kilocode_users.id, userId));
  session.answer.mockResolvedValueOnce('sent');

  const response = await reject({ rollout: false });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ rejected: true });
  expect(session.admitAnswerContinuation).not.toHaveBeenCalled();
  expect(balanceReads()).toHaveLength(0);
  expect(workspaceLookups).toBe(0);
});

it('does not queue a continuation after the rollout access is withdrawn', async () => {
  const response = await reject({ rollout: false });

  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: 'sandbox_v1_not_enabled' } });
  expect(session.admitAnswerContinuation).not.toHaveBeenCalled();
  expect(balanceReads()).toHaveLength(0);
});

it('does not queue a continuation for a blocked account', async () => {
  await client.db
    .update(kilocode_users)
    .set({ blocked_reason: 'fixture' })
    .where(eq(kilocode_users.id, userId));

  const response = await reject();

  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: 'account_blocked' } });
  expect(session.admitAnswerContinuation).not.toHaveBeenCalled();
  expect(balanceReads()).toHaveLength(0);
});

it('does not queue a billable continuation when the entitlement ended', async () => {
  workspace = workspaceRecord({ kind: 'cloudflare' });

  const response = await reject();

  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({
    error: { code: 'workspace_not_programmable', retryable: false },
  });
  expect(session.answer).toHaveBeenCalledOnce();
  expect(session.admitAnswerContinuation).not.toHaveBeenCalled();
  // Nothing billable was prepared: no balance read and no catalogue check.
  expect(balanceReads()).toHaveLength(0);
  expect(recorded.some(url => new URL(url).pathname.endsWith('/models/validate'))).toBe(false);
});

it('queues the continuation under the payer balance when the entitlement holds', async () => {
  const response = await reject();

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ rejected: true });
  expect(session.admitAnswerContinuation).toHaveBeenCalledOnce();
  expect(balanceReads()).toHaveLength(1);
  expect(recorded.some(url => new URL(url).pathname.endsWith('/models/validate'))).toBe(true);
});

it('answers a balance read failure as a retryable 503', async () => {
  balanceResponse = 'error';

  const response = await reject();

  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('2');
  expect(await response.json()).toMatchObject({
    error: { code: 'balance_unavailable', retryable: true },
  });
  expect(session.admitAnswerContinuation).not.toHaveBeenCalled();
});
