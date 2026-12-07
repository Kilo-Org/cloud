const mockGetBlobContent = jest.fn();
const mockFetchSessionSnapshot = jest.fn();
const mockRedisSet = jest.fn();

jest.mock('@/lib/r2/cli-sessions', () => ({
  getBlobContent: (...args: unknown[]) => mockGetBlobContent(...args),
}));

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: async () => ({ set: mockRedisSet }),
  getDeferredRedisClient: async () => ({ set: mockRedisSet }),
}));

jest.mock('@/lib/session-ingest-client', () => ({
  fetchSessionSnapshot: (...args: unknown[]) => mockFetchSessionSnapshot(...args),
}));

import { db } from '@kilocode/web-shared/lib/drizzle';
import { createSessionCallerForUser } from '@/routers/test-utils';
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
  cloud_billing_sku,
  container_usage_interval,
} from '@kilocode/db/schema';

async function insertAdmin(overrides: Parameters<typeof insertTestUser>[0] = {}) {
  return insertTestUser({ is_admin: true, ...overrides });
}

describe('admin.sessionTraces authorization', () => {
  beforeEach(() => {
    mockGetBlobContent.mockReset();
    mockFetchSessionSnapshot.mockReset();
    mockRedisSet.mockReset();
    // Every view claims its window unless a test says otherwise.
    mockRedisSet.mockResolvedValue('OK');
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

  test('a repeated view of one subject by one admin inside the window is one audit row', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const [session] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: owner.id,
        title: 'Refetched support trace',
        ui_messages_blob_url: 'sessions/refetched.json',
      })
      .returning();
    if (!session) throw new Error('Failed to create v1 session');
    mockGetBlobContent.mockResolvedValue([{ type: 'user', text: 'hello' }]);
    // The first fetch claims the window; the refetch inside it does not.
    mockRedisSet.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);

    const caller = await createSessionCallerForUser(viewer.id);
    await caller.admin.sessionTraces.getMessages({ session_id: session.session_id });
    await caller.admin.sessionTraces.getMessages({ session_id: session.session_id });

    const audits = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, viewer.id));
    expect(audits).toHaveLength(1);
    expect(mockRedisSet).toHaveBeenCalledTimes(2);
    expect(mockRedisSet).toHaveBeenCalledWith(
      `admin:session-view-audit:v1:${viewer.id}:cloud_agent_session.messages.view:${owner.id}`,
      '1',
      { nx: true, px: 60_000 }
    );
  });

  test('a view records the caller-supplied reason when it has one', async () => {
    const owner = await insertTestUser();
    const viewer = await insertAdmin({ can_view_sessions: true });
    const [session] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: owner.id,
        title: 'Justified support trace',
        ui_messages_blob_url: 'sessions/justified.json',
      })
      .returning();
    if (!session) throw new Error('Failed to create v1 session');
    mockGetBlobContent.mockResolvedValue([]);

    const caller = await createSessionCallerForUser(viewer.id);
    await caller.admin.sessionTraces.getMessages({
      session_id: session.session_id,
      reason: 'support ticket #4242',
    });

    const [audit] = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, viewer.id));
    expect(audit).toMatchObject({
      action: 'cloud_agent_session.messages.view',
      target_id: owner.id,
      metadata: { sessionId: session.session_id, reason: 'support ticket #4242' },
    });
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
    await expect(caller.admin.sessionTraces.get({ session_id: sessionId })).resolves.toMatchObject({
      session_id: sessionId,
      user: { id: owner.id },
    });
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
});
