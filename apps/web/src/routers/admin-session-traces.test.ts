const mockGetBlobContent = jest.fn();
const mockFetchSessionSnapshot = jest.fn();
const mockFetchSessionMessagesPage = jest.fn();
const mockFetchCloudAgentSessionHistory = jest.fn();
const mockRedisGet = jest.fn();
const mockRedisSet = jest.fn();

jest.mock('@/lib/r2/cli-sessions', () => ({
  getBlobContent: (...args: unknown[]) => mockGetBlobContent(...args),
}));

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: async () => ({ get: mockRedisGet, set: mockRedisSet }),
  getDeferredRedisClient: async () => ({ get: mockRedisGet, set: mockRedisSet }),
}));

jest.mock('@/lib/session-ingest-client', () => ({
  fetchSessionSnapshot: (...args: unknown[]) => mockFetchSessionSnapshot(...args),
  fetchSessionMessagesPage: (...args: unknown[]) => mockFetchSessionMessagesPage(...args),
}));

jest.mock('@/lib/cloud-agent-session-history', () => ({
  fetchCloudAgentSessionHistory: (...args: unknown[]) => mockFetchCloudAgentSessionHistory(...args),
}));

import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { adminRouter } from './admin-router';
import {
  getSessionContainerMetrics,
  getSessionContainerMetricsForInfo,
} from '@/routers/admin/session-container-telemetry';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import {
  admin_action_audit_logs,
  cliSessions,
  cli_sessions_v2,
  cloud_agent_sessions,
  cloud_agent_worktrees,
  cloud_billing_sku,
  container_usage_interval,
} from '@kilocode/db/schema';

const testRouter = createTRPCRouter({ admin: adminRouter });
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

async function insertAdmin(overrides: Parameters<typeof insertTestUser>[0] = {}) {
  return insertTestUser({ is_admin: true, ...overrides });
}

describe('admin.sessionTraces authorization', () => {
  // The window is a plain get/set pair on a key; this store reproduces it.
  let windows: Map<string, string>;

  beforeEach(() => {
    mockGetBlobContent.mockReset();
    mockFetchSessionSnapshot.mockReset();
    mockFetchSessionMessagesPage.mockReset();
    mockFetchCloudAgentSessionHistory.mockReset();
    mockRedisGet.mockReset();
    mockRedisSet.mockReset();
    windows = new Map();
    mockRedisGet.mockImplementation(async (key: string) => windows.get(key) ?? null);
    mockRedisSet.mockImplementation(async (key: string, value: string) => {
      windows.set(key, value);
      return 'OK';
    });
  });

  test.each([
    [
      'resolveCloudAgentSession',
      (caller: Awaited<ReturnType<typeof createSessionCallerForUser>>) =>
        caller.admin.sessionTraces.resolveCloudAgentSession({
          cloud_agent_session_id: 'agent_not_authorized',
        }),
    ],
    [
      'get',
      (caller: Awaited<ReturnType<typeof createSessionCallerForUser>>) =>
        caller.admin.sessionTraces.get({ session_id: crypto.randomUUID() }),
    ],
    [
      'getMessages',
      (caller: Awaited<ReturnType<typeof createSessionCallerForUser>>) =>
        caller.admin.sessionTraces.getMessages({ session_id: crypto.randomUUID() }),
    ],
    [
      'getContainerInfo',
      (caller: Awaited<ReturnType<typeof createSessionCallerForUser>>) =>
        caller.admin.sessionTraces.getContainerInfo({ session_id: crypto.randomUUID() }),
    ],
    [
      'getContainerMetrics',
      (caller: Awaited<ReturnType<typeof createSessionCallerForUser>>) =>
        caller.admin.sessionTraces.getContainerMetrics({ session_id: crypto.randomUUID() }),
    ],
    [
      'getApiConversationHistory',
      (caller: Awaited<ReturnType<typeof createSessionCallerForUser>>) =>
        caller.admin.sessionTraces.getApiConversationHistory({ session_id: crypto.randomUUID() }),
    ],
  ] as const)(
    '%s rejects non-admin, ordinary-admin, and superadmin-only callers',
    async (_, call) => {
      const nonAdmin = await insertTestUser();
      const ordinaryAdmin = await insertAdmin();
      const superadmin = await insertAdmin({ is_super_admin: true });

      await expect(call(await createSessionCallerForUser(nonAdmin.id))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Admin access required',
      });
      await expect(call(await createSessionCallerForUser(ordinaryAdmin.id))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Session viewing access required',
      });
      await expect(call(await createSessionCallerForUser(superadmin.id))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Session viewing access required',
      });
      expect(mockGetBlobContent).not.toHaveBeenCalled();
      expect(mockFetchSessionSnapshot).not.toHaveBeenCalled();
    }
  );

  test('rejects valid sensitive resource IDs before external reads', async () => {
    const owner = await insertTestUser();
    const ordinaryAdmin = await insertAdmin();
    const [v1] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: owner.id,
        title: 'Unauthorized support trace',
        ui_messages_blob_url: 'sessions/unauthorized-messages.json',
      })
      .returning();
    if (!v1) throw new Error('Failed to create unauthorized v1 session');
    const v2Id = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({ session_id: v2Id, kilo_user_id: owner.id });

    const caller = await createSessionCallerForUser(ordinaryAdmin.id);
    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: v1.session_id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: v2Id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockGetBlobContent).not.toHaveBeenCalled();
    expect(mockFetchSessionSnapshot).not.toHaveBeenCalled();
  });

  test('prefers the workspace manifest over a divergent legacy row', async () => {
    const manifestOwner = await insertTestUser();
    const legacyOwner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: `worktree_${crypto.randomUUID()}`,
      kilo_user_id: manifestOwner.id,
      session_manifest: [
        {
          sessionId,
          cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    await db
      .insert(cli_sessions_v2)
      .values({ session_id: sessionId, kilo_user_id: legacyOwner.id });
    mockFetchSessionSnapshot.mockResolvedValue({
      messages: [{ info: { id: 'msg_manifest' }, parts: [] }],
    });

    const caller = await createSessionCallerForUser(viewer.id);
    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: sessionId })
    ).resolves.toMatchObject({ format: 'v2' });
    expect(mockFetchSessionSnapshot).toHaveBeenCalledWith(sessionId, manifestOwner.id);
  });

  test('a session viewer reads a hosted session that exists only in the workspace manifest', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: `worktree_${crypto.randomUUID()}`,
      kilo_user_id: owner.id,
      session_manifest: [
        {
          sessionId,
          cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    mockFetchSessionSnapshot.mockResolvedValue({
      messages: [{ info: { id: 'msg_manifest' }, parts: [] }],
    });

    const caller = await createSessionCallerForUser(viewer.id);
    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: sessionId })
    ).resolves.toMatchObject({ format: 'v2' });
    expect(mockFetchSessionSnapshot).toHaveBeenCalledWith(sessionId, owner.id);
  });

  test('a session viewer can resolve and read v1 metadata and blob-backed content', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const cloudAgentSessionId = `agent_${crypto.randomUUID()}`;
    const [session] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: owner.id,
        title: 'Support trace',
        cloud_agent_session_id: cloudAgentSessionId,
        ui_messages_blob_url: 'sessions/messages.json',
        api_conversation_history_blob_url: 'sessions/history.json',
      })
      .returning();
    if (!session) throw new Error('Failed to create v1 session');

    const caller = await createSessionCallerForUser(viewer.id);
    mockGetBlobContent
      .mockResolvedValueOnce([{ type: 'user', text: 'hello' }])
      .mockResolvedValueOnce([{ role: 'user', content: 'hello' }]);
    await expect(
      caller.admin.sessionTraces.resolveCloudAgentSession({
        cloud_agent_session_id: cloudAgentSessionId,
      })
    ).resolves.toEqual({ session_id: session.session_id });
    await expect(
      caller.admin.sessionTraces.get({ session_id: session.session_id })
    ).resolves.toMatchObject({ session_id: session.session_id, user: { id: owner.id } });
    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: session.session_id })
    ).resolves.toEqual({ messages: [{ type: 'user', text: 'hello' }], format: 'v1' });
    await expect(
      caller.admin.sessionTraces.getApiConversationHistory({ session_id: session.session_id })
    ).resolves.toEqual({ history: [{ role: 'user', content: 'hello' }] });
    expect(mockGetBlobContent).toHaveBeenNthCalledWith(1, 'sessions/messages.json');
    expect(mockGetBlobContent).toHaveBeenNthCalledWith(2, 'sessions/history.json');

    const audits = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, viewer.id));
    expect(audits.map(audit => audit.action).sort()).toEqual([
      'cloud_agent_session.api_history.view',
      'cloud_agent_session.messages.view',
    ]);
    for (const audit of audits) {
      expect(audit).toMatchObject({
        target_type: 'user',
        target_id: owner.id,
        metadata: { sessionId: session.session_id },
      });
    }
  });

  async function insertV1Session(ownerId: string, title: string) {
    const [session] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: ownerId,
        title,
        ui_messages_blob_url: `sessions/${crypto.randomUUID()}.json`,
      })
      .returning();
    if (!session) throw new Error('Failed to create v1 session');
    return session;
  }

  async function auditsFor(viewerId: string) {
    return db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, viewerId));
  }

  test('a repeated view of one session by one admin inside the window is one audit row', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const session = await insertV1Session(owner.id, 'Refetched support trace');
    mockGetBlobContent.mockResolvedValue([{ type: 'user', text: 'hello' }]);

    const caller = await createSessionCallerForUser(viewer.id);
    await caller.admin.sessionTraces.getMessages({ session_id: session.session_id });
    await caller.admin.sessionTraces.getMessages({ session_id: session.session_id });

    expect(await auditsFor(viewer.id)).toHaveLength(1);
    expect(mockRedisGet).toHaveBeenCalledTimes(2);
    expect(mockRedisSet).toHaveBeenCalledTimes(1);
    expect(mockRedisGet).toHaveBeenCalledWith(
      `admin:session-view-audit:v1:${viewer.id}:cloud_agent_session.messages.view:${session.session_id}`
    );
    expect(mockRedisSet).toHaveBeenCalledWith(
      `admin:session-view-audit:v1:${viewer.id}:cloud_agent_session.messages.view:${session.session_id}`,
      '1',
      { px: 60_000 }
    );
  });

  test('two different sessions of one owner inside the window are both audited', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const first = await insertV1Session(owner.id, 'First support trace');
    const second = await insertV1Session(owner.id, 'Second support trace');
    mockGetBlobContent.mockResolvedValue([]);

    const caller = await createSessionCallerForUser(viewer.id);
    await caller.admin.sessionTraces.getMessages({ session_id: first.session_id });
    await caller.admin.sessionTraces.getMessages({ session_id: second.session_id });

    const audits = await auditsFor(viewer.id);
    expect(audits).toHaveLength(2);
    expect(audits.map(audit => audit.metadata)).toEqual([
      { sessionId: first.session_id },
      { sessionId: second.session_id },
    ]);
  });

  test('a justified view is never coalesced by a reasonless one inside the window', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const session = await insertV1Session(owner.id, 'Justified support trace');
    mockGetBlobContent.mockResolvedValue([]);

    const caller = await createSessionCallerForUser(viewer.id);
    await caller.admin.sessionTraces.getMessages({ session_id: session.session_id });
    await caller.admin.sessionTraces.getMessages({
      session_id: session.session_id,
      reason: 'support ticket #4242',
    });

    const audits = await auditsFor(viewer.id);
    expect(audits).toHaveLength(2);
    // A justified access consults no window, so only the reasonless view opened one.
    expect(mockRedisGet).toHaveBeenCalledTimes(1);
    expect(mockRedisSet).toHaveBeenCalledTimes(1);
    expect(audits[1]?.metadata).toEqual({
      sessionId: session.session_id,
      reason: 'support ticket #4242',
    });
  });

  test('a reason with an email address is stored redacted', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const session = await insertV1Session(owner.id, 'Redacted support trace');
    mockGetBlobContent.mockResolvedValue([]);

    const caller = await createSessionCallerForUser(viewer.id);
    await caller.admin.sessionTraces.getMessages({
      session_id: session.session_id,
      reason: 'asked by customer@example.com',
    });

    const [audit] = await auditsFor(viewer.id);
    expect(audit?.metadata).toEqual({
      sessionId: session.session_id,
      reason: 'asked by [redacted-email]',
    });
  });

  test.each([
    ['nul', 'bad\u0000reason'],
    ['control', 'bad\u0007reason'],
  ])('a reason with a %s character is rejected at the input boundary', async (_label, reason) => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const session = await insertV1Session(owner.id, 'Rejected support trace');

    const caller = await createSessionCallerForUser(viewer.id);
    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: session.session_id, reason })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await auditsFor(viewer.id)).toEqual([]);
  });

  test('a failed insert opens no window, so the refetch is audited', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const session = await insertV1Session(owner.id, 'Retried support trace');
    mockGetBlobContent.mockResolvedValue([]);
    const insert = jest.spyOn(db, 'insert').mockImplementationOnce((() => {
      throw new Error('audit table unavailable');
    }) as never);

    try {
      const caller = await createSessionCallerForUser(viewer.id);
      await caller.admin.sessionTraces.getMessages({ session_id: session.session_id });
      expect(await auditsFor(viewer.id)).toEqual([]);
      expect(mockRedisSet).not.toHaveBeenCalled();

      await caller.admin.sessionTraces.getMessages({ session_id: session.session_id });
      expect(await auditsFor(viewer.id)).toHaveLength(1);
      expect(mockRedisSet).toHaveBeenCalledTimes(1);
    } finally {
      insert.mockRestore();
    }
  });

  test('an overlapping request audits while the first insert is still in flight', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const session = await insertV1Session(owner.id, 'Overlapping support trace');
    mockGetBlobContent.mockResolvedValue([]);
    const released = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const insert = jest.spyOn(db, 'insert').mockImplementationOnce((() => ({
      values: () => ({
        returning: async () => {
          started.resolve();
          await released.promise;
          throw new Error('audit table unavailable');
        },
      }),
    })) as never);

    try {
      const caller = await createSessionCallerForUser(viewer.id);
      const held = caller.admin.sessionTraces.getMessages({ session_id: session.session_id });
      await started.promise;

      // The first request has not opened a window yet, so the second records.
      await caller.admin.sessionTraces.getMessages({ session_id: session.session_id });
      expect(await auditsFor(viewer.id)).toHaveLength(1);

      released.resolve();
      await held;
      // The failed first request wrote no second row and opened the window only
      // on success, so the single durable row stands.
      expect(await auditsFor(viewer.id)).toHaveLength(1);
      expect(mockRedisSet).toHaveBeenCalledTimes(1);
    } finally {
      insert.mockRestore();
    }
  });

  test('a Redis outage still returns the transcript and writes the audit row', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const session = await insertV1Session(owner.id, 'Outage support trace');
    mockGetBlobContent.mockResolvedValue([{ type: 'user', text: 'hello' }]);
    mockRedisGet.mockRejectedValueOnce(new Error('redis unavailable'));
    mockRedisSet.mockRejectedValueOnce(new Error('redis unavailable'));

    const caller = await createSessionCallerForUser(viewer.id);
    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: session.session_id })
    ).resolves.toEqual({ messages: [{ type: 'user', text: 'hello' }], format: 'v1' });
    expect(await auditsFor(viewer.id)).toHaveLength(1);
  });

  test('an uppercase session id addresses the canonical stored session', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const session = await insertV1Session(owner.id, 'Canonical support trace');
    mockGetBlobContent.mockResolvedValue([]);

    const caller = await createSessionCallerForUser(viewer.id);
    await caller.admin.sessionTraces.getMessages({
      session_id: session.session_id.toUpperCase(),
    });

    expect(mockRedisGet).toHaveBeenCalledWith(
      `admin:session-view-audit:v1:${viewer.id}:cloud_agent_session.messages.view:${session.session_id}`
    );
    const [audit] = await auditsFor(viewer.id);
    expect(audit?.metadata).toEqual({ sessionId: session.session_id });
  });

  test('resolveCloudAgentSession prefers a v2 session over a legacy v1 row with the same id', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const cloudAgentSessionId = `agent_${crypto.randomUUID()}`;
    const v2SessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: v2SessionId,
      kilo_user_id: owner.id,
      cloud_agent_session_id: cloudAgentSessionId,
    });
    await db.insert(cliSessions).values({
      kilo_user_id: owner.id,
      title: 'Shadowing v1 session',
      cloud_agent_session_id: cloudAgentSessionId,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    await expect(
      caller.admin.sessionTraces.resolveCloudAgentSession({
        cloud_agent_session_id: cloudAgentSessionId,
      })
    ).resolves.toEqual({ session_id: v2SessionId });
  });

  test('a session viewer can resolve and read v2 metadata and messages', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    const cloudAgentSessionId = `agent_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
      cloud_agent_session_id: cloudAgentSessionId,
      briefing_excerpt: {
        messageId: 'message-1',
        completedAt: '2026-01-01T00:00:00.000Z',
        text: 'briefing quotes the conversation',
      },
    });

    const caller = await createSessionCallerForUser(viewer.id);
    mockFetchSessionSnapshot.mockResolvedValue({
      info: { id: sessionId },
      messages: [{ info: { id: 'message-1', role: 'user' }, parts: [] }],
    });
    await expect(
      caller.admin.sessionTraces.resolveCloudAgentSession({
        cloud_agent_session_id: cloudAgentSessionId,
      })
    ).resolves.toEqual({ session_id: sessionId });
    const metadata = await caller.admin.sessionTraces.get({ session_id: sessionId });
    expect(metadata).toMatchObject({ session_id: sessionId, user: { id: owner.id } });
    expect(metadata).not.toHaveProperty('briefing_excerpt');
    expect(metadata).not.toHaveProperty('live_summary');
    await expect(
      caller.admin.sessionTraces.getApiConversationHistory({ session_id: sessionId })
    ).resolves.toEqual({ history: null });
    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: sessionId })
    ).resolves.toEqual({
      messages: [{ info: { id: 'message-1', role: 'user' }, parts: [] }],
      format: 'v2',
    });
    expect(mockFetchSessionSnapshot).toHaveBeenCalledWith(sessionId, owner.id);

    // v2 has no API history, so only the messages view is recorded; metadata
    // reads (get, resolve) are not content views.
    const audits = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, viewer.id));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'cloud_agent_session.messages.view',
      target_id: owner.id,
      metadata: { sessionId },
    });
  });

  test('a session viewer can resolve a control-plane workspace_ session ID', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    const cloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
      cloud_agent_session_id: cloudAgentSessionId,
      cloud_agent_session_scope_id: cloudAgentSessionId,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    await expect(
      caller.admin.sessionTraces.resolveCloudAgentSession({
        cloud_agent_session_id: cloudAgentSessionId,
      })
    ).resolves.toEqual({ session_id: sessionId });
  });

  test('resolveCloudAgentSession accepts retired cloud agent session prefixes and rejects others', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    const cloudAgentSessionId = `sess_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
      cloud_agent_session_id: cloudAgentSessionId,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    await expect(
      caller.admin.sessionTraces.resolveCloudAgentSession({
        cloud_agent_session_id: cloudAgentSessionId,
      })
    ).resolves.toEqual({ session_id: sessionId });
    await expect(
      caller.admin.sessionTraces.resolveCloudAgentSession({
        cloud_agent_session_id: 'unrecognized_session',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('getMessages sorts v2 messages and parts by time-ordered ID like the cloud-agent-next UI', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    // The session-ingest export streams in ingest order, which can differ from
    // conversation order (assistant turn ingested before its user prompt).
    mockFetchSessionSnapshot.mockResolvedValue({
      info: { id: sessionId },
      messages: [
        {
          info: { id: 'msg_000000000002b', role: 'assistant' },
          parts: [{ id: 'part_000000000002b' }, { id: 'part_000000000001a' }],
        },
        { info: { id: 'msg_000000000001a', role: 'user' }, parts: [] },
      ],
    });

    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: sessionId })
    ).resolves.toEqual({
      messages: [
        { info: { id: 'msg_000000000001a', role: 'user' }, parts: [] },
        {
          info: { id: 'msg_000000000002b', role: 'assistant' },
          parts: [{ id: 'part_000000000001a' }, { id: 'part_000000000002b' }],
        },
      ],
      format: 'v2',
    });
  });

  test('getMessages falls back to Cloud Agent history when the v2 mirrors have no messages', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    const cloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
      cloud_agent_session_id: cloudAgentSessionId,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    mockFetchSessionSnapshot.mockResolvedValue({ info: {}, messages: [] });
    const message = {
      info: { id: 'message-1', sessionID: sessionId, role: 'user' },
      parts: [],
    };
    mockFetchCloudAgentSessionHistory.mockResolvedValue({
      messages: [message],
      omittedItemCount: 2,
    });

    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: sessionId })
    ).resolves.toEqual({
      messages: [message],
      incompleteMessageCount: 2,
      format: 'v2',
    });
    expect(mockFetchCloudAgentSessionHistory).toHaveBeenCalledWith({
      ownerUserId: owner.id,
      organizationId: null,
      cloudAgentSessionId,
      kiloSessionId: sessionId,
    });
  });

  test('getMessages reads the paged ingest history for a CLI session with an empty export', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    mockFetchSessionSnapshot.mockResolvedValue({ info: {}, messages: [] });
    const message = {
      info: { id: `msg_${'a'.repeat(26)}`, sessionID: sessionId, role: 'user' },
      parts: [],
    };
    mockFetchSessionMessagesPage.mockResolvedValue({
      kiloSessionId: sessionId,
      history: { messages: [message], nextCursor: null, omittedItemCount: 1 },
    });

    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: sessionId })
    ).resolves.toEqual({
      messages: [message],
      incompleteMessageCount: 1,
      format: 'v2',
    });
    expect(mockFetchSessionMessagesPage).toHaveBeenCalledWith(
      sessionId,
      owner.id,
      expect.objectContaining({ limit: 100, budgetMs: expect.any(Number) })
    );
    expect(mockFetchCloudAgentSessionHistory).not.toHaveBeenCalled();
  });

  test('getMessages falls back to Cloud Agent history when the mirror has no record', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    const cloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
      cloud_agent_session_id: cloudAgentSessionId,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    mockFetchSessionSnapshot.mockResolvedValue(null);
    const message = {
      info: { id: 'message-1', sessionID: sessionId, role: 'user' },
      parts: [],
    };
    mockFetchCloudAgentSessionHistory.mockResolvedValue({
      messages: [message],
      omittedItemCount: 0,
    });

    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: sessionId })
    ).resolves.toEqual({ messages: [message], format: 'v2' });
    expect(mockFetchCloudAgentSessionHistory).toHaveBeenCalledWith({
      ownerUserId: owner.id,
      organizationId: null,
      cloudAgentSessionId,
      kiloSessionId: sessionId,
    });
  });

  test('getMessages returns the fallback omission count when it filters every message', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    mockFetchSessionSnapshot.mockResolvedValue({ info: {}, messages: [] });
    mockFetchSessionMessagesPage.mockResolvedValue({
      kiloSessionId: sessionId,
      history: { messages: [], nextCursor: null, omittedItemCount: 3 },
    });

    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: sessionId })
    ).resolves.toEqual({ messages: [], incompleteMessageCount: 3, format: 'v2' });
  });

  test('getMessages keeps the fallback omission count when an earlier mirror failed', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    mockFetchSessionSnapshot.mockRejectedValue(new Error('Session Ingest is unavailable'));
    mockFetchSessionMessagesPage.mockResolvedValue({
      kiloSessionId: sessionId,
      history: { messages: [], nextCursor: null, omittedItemCount: 2 },
    });

    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: sessionId })
    ).resolves.toEqual({ messages: [], incompleteMessageCount: 2, format: 'v2' });
  });

  test('getMessages returns fallback messages when the mirror read fails', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    mockFetchSessionSnapshot.mockRejectedValue(new Error('Session Ingest is unavailable'));
    const message = {
      info: { id: `msg_${'a'.repeat(26)}`, sessionID: sessionId, role: 'user' },
      parts: [],
    };
    mockFetchSessionMessagesPage.mockResolvedValue({
      kiloSessionId: sessionId,
      history: { messages: [message], nextCursor: null, omittedItemCount: 0 },
    });

    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: sessionId })
    ).resolves.toEqual({ messages: [message], format: 'v2' });
  });

  test('getMessages surfaces a fallback read that exceeds the page cap', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    mockFetchSessionSnapshot.mockResolvedValue({ info: {}, messages: [] });
    mockFetchSessionMessagesPage.mockResolvedValue({
      kiloSessionId: sessionId,
      history: { messages: [], nextCursor: 'more', omittedItemCount: 0 },
    });

    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: sessionId })
    ).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
      message: expect.stringContaining('exceeds the admin read cap'),
    });
  });

  test('getMessages surfaces an unreadable transcript instead of an empty session', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
      cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    // The shape session-ingest-client builds on its legacy arm, which is the one
    // `fetchSessionTranscript` reaches with a plain user ID. The typed
    // SessionIngestUnavailableError needs an object credential, so it is not
    // reachable from this caller.
    mockFetchSessionSnapshot.mockRejectedValue(
      new Error('Session ingest export failed: 503 Service Unavailable')
    );
    mockFetchCloudAgentSessionHistory.mockResolvedValue(null);
    mockFetchSessionMessagesPage.mockResolvedValue({ kiloSessionId: sessionId, history: null });

    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: sessionId })
    ).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
      message: 'Failed to load the session transcript: Session Ingest export failed: 503',
    });
  });

  test('getMessages never echoes an upstream response body', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    const sentinel = 'SENTINEL_UPSTREAM_BODY_7be1';
    mockFetchSessionSnapshot.mockRejectedValue(
      new Error(`Session ingest export failed: 500 Internal Server Error - ${sentinel}`)
    );
    mockFetchSessionMessagesPage.mockResolvedValue({ kiloSessionId: sessionId, history: null });

    let message = '';
    try {
      await caller.admin.sessionTraces.getMessages({ session_id: sessionId });
    } catch (error) {
      if (error instanceof Error) message = error.message;
    }

    expect(message).toContain('Session Ingest export failed: 500');
    expect(message).not.toContain(sentinel);
  });

  test('getMessages reads ingest history when the Cloud Agent session read fails', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    const cloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
      cloud_agent_session_id: cloudAgentSessionId,
    });

    const caller = await createSessionCallerForUser(viewer.id);
    mockFetchSessionSnapshot.mockResolvedValue({ info: {}, messages: [] });
    mockFetchCloudAgentSessionHistory.mockRejectedValue(
      new Error('Session history is temporarily unavailable')
    );
    const message = {
      info: { id: `msg_${'a'.repeat(26)}`, sessionID: sessionId, role: 'user' },
      parts: [],
    };
    mockFetchSessionMessagesPage.mockResolvedValue({
      kiloSessionId: sessionId,
      history: { messages: [message], nextCursor: null, omittedItemCount: 0 },
    });

    await expect(
      caller.admin.sessionTraces.getMessages({ session_id: sessionId })
    ).resolves.toEqual({ messages: [message], format: 'v2' });
    expect(mockFetchCloudAgentSessionHistory).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionId })
    );
    expect(mockFetchSessionMessagesPage).toHaveBeenCalledWith(
      sessionId,
      owner.id,
      expect.objectContaining({ limit: 100 })
    );
  });

  test('a session viewer can read Cloud Agent container identity, SKU, and recorded capacity', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    const cloudAgentSessionId = `agent_${crypto.randomUUID()}`;
    const sandboxId = `istd-${'a'.repeat(48)}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
      cloud_agent_session_id: cloudAgentSessionId,
      created_at: '2026-07-31T08:43:36.040Z',
      updated_at: '2026-07-31T08:55:07.000Z',
    });
    await db.insert(cloud_agent_sessions).values({
      cloud_agent_session_id: cloudAgentSessionId,
      kilo_session_id: sessionId,
      initial_message_id: `msg_${crypto.randomUUID()}`,
      sandbox_id: sandboxId,
      created_at: '2026-07-31T08:43:36.040Z',
    });
    await db.insert(cloud_billing_sku).values({
      id: 'cloud-agent-standard-test',
      name: 'Cloud Agent Standard',
      unit: 'second',
      rate_cents_per_unit: '0.001',
    });
    await db.insert(container_usage_interval).values({
      id: `cloud-agent-next-sandbox-containment:${sandboxId}:1`,
      service: 'cloud-agent-next-sandbox-containment',
      instance_id: sandboxId,
      start_epoch_ms: 1,
      cloud_billing_sku_id: 'cloud-agent-standard-test',
      context_fingerprint: 'b'.repeat(64),
      subject_type: 'user',
      subject_id: owner.id,
      actor_type: 'user',
      actor_id: owner.id,
      session_id: cloudAgentSessionId,
      started_at: '2026-07-31T08:20:00.000Z',
      last_seen_at: '2026-07-31T09:30:00.000Z',
      metadata: {
        durable_object_id: 'durable-object-id',
        container_class: 'SandboxContainment',
        vcpu: '4',
        memory_mib: '12288',
        disk_mb: '20000',
      },
    });

    const caller = await createSessionCallerForUser(viewer.id);
    await expect(
      caller.admin.sessionTraces.getContainerInfo({ session_id: sessionId })
    ).resolves.toMatchObject({
      cloudAgentSessionId,
      sandboxId,
      scope: 'isolated',
      intervals: [
        {
          cloudflareInstanceId: 'durable-object-id',
          containerClass: 'SandboxContainment',
          sku: { id: 'cloud-agent-standard-test', name: 'Cloud Agent Standard' },
          capacity: { vcpu: 4, memoryBytes: 12_884_901_888, diskBytes: 20_000_000_000 },
          capacitySource: 'recorded',
        },
      ],
    });

    let providerWindows: unknown;
    await expect(
      getSessionContainerMetrics(sessionId, async input => {
        providerWindows = input.windows;
        return { rows: [], partial: false, issues: [] };
      })
    ).resolves.toMatchObject({ available: true });
    expect(providerWindows).toEqual([
      {
        key: `cloud-agent-next-sandbox-containment:${sandboxId}:1`,
        instanceId: 'durable-object-id',
        start: '2026-07-31T08:33:36.040Z',
        end: '2026-07-31T09:05:07.000Z',
      },
    ]);

    const info = await caller.admin.sessionTraces.getContainerInfo({ session_id: sessionId });
    expect(info).not.toBeNull();
    if (!info) throw new Error('Expected container info');
    await expect(
      getSessionContainerMetricsForInfo({
        ...info,
        windowStartAt: '2026-07-31T10:00:00.000Z',
        windowEndAt: '2026-07-31T10:10:00.000Z',
      })
    ).resolves.toEqual({ available: false, reason: 'no_overlapping_intervals' });

    const childSessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: childSessionId,
      kilo_user_id: owner.id,
      cloud_agent_session_scope_id: cloudAgentSessionId,
      created_at: '2026-07-31T08:44:00.000Z',
      updated_at: '2026-07-31T08:50:00.000Z',
    });
    await expect(
      caller.admin.sessionTraces.getContainerInfo({ session_id: childSessionId })
    ).resolves.toMatchObject({ cloudAgentSessionId, sandboxId });
  });

  test('container info trims durable_object_id and rejects whitespace-only or overlong values', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const sessionId = `ses_${crypto.randomUUID()}`;
    const cloudAgentSessionId = `agent_${crypto.randomUUID()}`;
    const sandboxId = `istd-${'b'.repeat(48)}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner.id,
      cloud_agent_session_id: cloudAgentSessionId,
      created_at: '2026-07-31T08:43:36.040Z',
      updated_at: '2026-07-31T08:55:07.000Z',
    });
    await db.insert(cloud_agent_sessions).values({
      cloud_agent_session_id: cloudAgentSessionId,
      kilo_session_id: sessionId,
      initial_message_id: `msg_${crypto.randomUUID()}`,
      sandbox_id: sandboxId,
      created_at: '2026-07-31T08:43:36.040Z',
    });
    await db.insert(cloud_billing_sku).values({
      id: 'cloud-agent-standard-trimmed-test',
      name: 'Cloud Agent Standard',
      unit: 'second',
      rate_cents_per_unit: '0.001',
    });
    const metadataVariants = [
      {
        id: `cloud-agent-next-sandbox-containment:${sandboxId}:1`,
        startedAt: '2026-07-31T08:20:00.000Z',
        metadata: {
          durable_object_id: '  durable-object-id  ',
          vcpu: '4',
          memory_mib: '12288',
          disk_mb: '20000',
        },
      },
      {
        id: `cloud-agent-next-sandbox-containment:${sandboxId}:2`,
        startedAt: '2026-07-31T08:21:00.000Z',
        metadata: {
          durable_object_id: '   ',
          vcpu: '4',
          memory_mib: '12288',
          disk_mb: '20000',
        },
      },
      {
        id: `cloud-agent-next-sandbox-containment:${sandboxId}:3`,
        startedAt: '2026-07-31T08:22:00.000Z',
        metadata: {
          durable_object_id: 'x'.repeat(257),
          vcpu: '4',
          memory_mib: '12288',
          disk_mb: '20000',
        },
      },
    ];
    await db.insert(container_usage_interval).values(
      metadataVariants.map((variant, index) => ({
        id: variant.id,
        service: 'cloud-agent-next-sandbox-containment',
        instance_id: sandboxId,
        start_epoch_ms: index + 1,
        cloud_billing_sku_id: 'cloud-agent-standard-trimmed-test',
        context_fingerprint: 'c'.repeat(64),
        subject_type: 'user' as const,
        subject_id: owner.id,
        actor_type: 'user' as const,
        actor_id: owner.id,
        session_id: cloudAgentSessionId,
        started_at: variant.startedAt,
        last_seen_at: '2026-07-31T09:30:00.000Z',
        stopped_at: '2026-07-31T09:30:00.000Z',
        close_reason: 'reconciled' as const,
        status: 'closed' as const,
        metadata: variant.metadata,
      }))
    );

    const caller = await createSessionCallerForUser(viewer.id);
    const info = await caller.admin.sessionTraces.getContainerInfo({ session_id: sessionId });
    expect(info?.intervals).toMatchObject([
      {
        cloudflareInstanceId: 'durable-object-id',
        capacitySource: 'recorded',
      },
      {
        cloudflareInstanceId: null,
        capacity: { vcpu: 4, memoryBytes: 12_884_901_888, diskBytes: 20_000_000_000 },
        capacitySource: 'configured',
      },
      {
        cloudflareInstanceId: null,
        capacity: { vcpu: 4, memoryBytes: 12_884_901_888, diskBytes: 20_000_000_000 },
        capacitySource: 'configured',
      },
    ]);
  });
});
