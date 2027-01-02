import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import {
  adminBotRequestsRouter,
  buildBotRequestsListQuery,
  buildNewUsersPerDayQuery,
} from './admin-bot-requests-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  admin_action_audit_logs,
  bot_request_cloud_agent_sessions,
  bot_requests,
  kilocode_users,
  type User,
} from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { randomUUID } from 'crypto';
const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ botRequests: adminBotRequestsRouter }),
});
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

describe('adminBotRequestsRouter.getById', () => {
  let adminUser: User;
  const createdUserIds: string[] = [];
  const createdBotRequestIds: string[] = [];

  beforeEach(async () => {
    adminUser = await insertTestUser({
      google_user_email: `admin-bot-requests-${randomUUID()}@example.com`,
      is_admin: true,
      can_view_sessions: true,
    });
    createdUserIds.push(adminUser.id);
  });

  afterEach(async () => {
    if (createdBotRequestIds.length > 0) {
      await db.delete(bot_requests).where(inArray(bot_requests.id, createdBotRequestIds));
      createdBotRequestIds.length = 0;
    }
    if (createdUserIds.length > 0) {
      await db
        .delete(admin_action_audit_logs)
        .where(inArray(admin_action_audit_logs.actor_id, createdUserIds));
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
      createdUserIds.length = 0;
    }
  });

  async function insertPagedBotRequest(id: string, createdAt: string) {
    await db.insert(bot_requests).values({
      id,
      created_by: adminUser.id,
      platform: 'slack',
      platform_thread_id: `slack:T1:C1:${randomUUID()}`,
      platform_message_id: `message-${randomUUID()}`,
      user_message: 'Run the task',
      status: 'pending',
      created_at: createdAt,
    });
    createdBotRequestIds.push(id);
  }

  async function insertBotRequest(
    legacyCloudAgentSessionId: string | null,
    ownerId: string = adminUser.id
  ) {
    const [row] = await db
      .insert(bot_requests)
      .values({
        created_by: ownerId,
        platform: 'slack',
        platform_thread_id: `slack:T1:C1:${randomUUID()}`,
        platform_message_id: `message-${randomUUID()}`,
        user_message: 'Run the task',
        status: 'pending',
        cloud_agent_session_id: legacyCloudAgentSessionId,
      })
      .returning({ id: bot_requests.id });
    if (!row) throw new Error('Failed to insert bot request fixture');
    createdBotRequestIds.push(row.id);
    return row.id;
  }

  it('rejects admins without session viewing access from list and detail', async () => {
    const botRequestId = await insertBotRequest('legacy-scalar-session');
    const adminWithoutView = await insertTestUser({
      google_user_email: `admin-bot-requests-denied-${randomUUID()}@example.com`,
      is_admin: true,
    });
    createdUserIds.push(adminWithoutView.id);
    const caller = await createSessionCallerForUser(adminWithoutView.id);

    await expect(caller.admin.botRequests.list({ limit: 10 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(caller.admin.botRequests.getById({ id: botRequestId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    const auditRows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, adminWithoutView.id));
    expect(auditRows).toEqual([]);
  });

  it('records list and detail views without storing customer text or email addresses', async () => {
    const customer = await insertTestUser({
      google_user_email: `bot-requests-customer-${randomUUID()}@example.com`,
    });
    createdUserIds.push(customer.id);
    const botRequestId = await insertBotRequest('session-audit', customer.id);
    await db
      .update(bot_requests)
      .set({ user_message: 'private customer prompt', error_message: 'private failure detail' })
      .where(eq(bot_requests.id, botRequestId));
    const caller = await createSessionCallerForUser(adminUser.id);

    await caller.admin.botRequests.list({ limit: 10 });
    await caller.admin.botRequests.getById({ id: botRequestId });

    const auditRows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.actor_id, adminUser.id),
          inArray(admin_action_audit_logs.action, [
            'bot_requests.list.view',
            'bot_requests.detail.view',
          ])
        )
      );
    expect(auditRows).toHaveLength(2);
    expect(auditRows.find(row => row.action === 'bot_requests.list.view')).toMatchObject({
      target_type: null,
      target_id: null,
      metadata: { limit: 10, hasCursor: false },
    });
    expect(auditRows.find(row => row.action === 'bot_requests.detail.view')).toMatchObject({
      target_type: 'user',
      target_id: customer.id,
      metadata: { botRequestId },
    });
    const stored = JSON.stringify(
      auditRows.map(row => ({
        message: row.message,
        metadata: row.metadata,
        targetId: row.target_id,
      }))
    );
    expect(stored).not.toContain('private customer prompt');
    expect(stored).not.toContain('private failure detail');
    expect(stored).not.toContain(adminUser.google_user_email);
    expect(stored).not.toContain(customer.google_user_email);
  });

  it('reads ordered sibling sessions from the child table and derives the latest session id', async () => {
    const botRequestId = await insertBotRequest('legacy-scalar-session');
    const spawnGroupId = randomUUID();

    await db.insert(bot_request_cloud_agent_sessions).values([
      {
        bot_request_id: botRequestId,
        spawn_group_id: spawnGroupId,
        cloud_agent_session_id: 'session-b',
        callback_step: 2,
        status: 'completed',
      },
      {
        bot_request_id: botRequestId,
        spawn_group_id: spawnGroupId,
        cloud_agent_session_id: 'session-a',
        callback_step: 1,
        status: 'running',
      },
    ]);

    const result = await (
      await createSessionCallerForUser(adminUser.id)
    ).admin.botRequests.getById({ id: botRequestId });

    expect(result.cloudAgentSessions.map(session => session.cloudAgentSessionId)).toEqual([
      'session-a',
      'session-b',
    ]);
    expect(result.cloudAgentSessionId).toBe('session-b');
  });

  it('does not derive the session id from the legacy scalar column when no child session exists', async () => {
    const botRequestId = await insertBotRequest('legacy-scalar-session');

    const result = await (
      await createSessionCallerForUser(adminUser.id)
    ).admin.botRequests.getById({ id: botRequestId });

    expect(result.cloudAgentSessions).toEqual([]);
    expect(result.cloudAgentSessionId).toBeNull();
  });

  it('bounds the newUsersPerDay query to the requested date window with a prior-history anti-join', () => {
    const { sql } = buildNewUsersPerDayQuery(new Date('2026-12-01T12:34:56.789Z')).toSQL();
    const normalized = sql.replace(/\s+/g, ' ');

    expect(normalized).toContain('WHERE "bot_requests"."created_at" >= DATE($');
    expect(normalized).toMatch(/DATE\(\$\d+\)::timestamptz/);
    expect(normalized).toContain('GROUP BY "bot_requests"."created_by"');
    expect(normalized).toContain('NOT EXISTS (');
    expect(normalized).toContain('prior_requests.created_by = window_users.created_by');
    expect(normalized).toContain('prior_requests.created_at < DATE($');
  });

  it('builds a keyset pagination query without offset or per-page count', () => {
    const { sql, params } = buildBotRequestsListQuery({
      limit: 25,
      cursor: {
        createdAt: '2026-12-01T12:34:56.789123Z',
        id: '00000000-0000-4000-8000-000000000001',
      },
    }).toSQL();
    const normalized = sql.replace(/\s+/g, ' ').toLowerCase();

    expect(normalized).toContain('"bot_requests"."created_at" <= $');
    expect(normalized).toMatch(/"bot_requests"\."created_at" < \$/);
    expect(normalized).toContain('"bot_requests"."id" < $');
    expect(normalized).toContain(
      'order by "bot_requests"."created_at" desc, "bot_requests"."id" desc'
    );
    expect(normalized).not.toMatch(/\boffset\b/);
    expect(normalized).not.toMatch(/count\(\s*\*\s*\)/);
    expect(params).toContain(26);
  });

  it('paginates equal-timestamp requests deterministically and ignores concurrent inserts', async () => {
    const caller = await createSessionCallerForUser(adminUser.id);
    const timestamp = '2099-01-01T00:00:00.123456Z';
    const ids = Array.from(
      { length: 25 },
      (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
    );

    for (const id of ids) {
      await insertPagedBotRequest(id, timestamp);
    }

    const first = await caller.admin.botRequests.list({ limit: 10 });
    expect(first.requests.map(row => row.id)).toEqual(ids.slice(15).reverse());
    expect(first.pagination.nextCursor?.id).toBe(ids[15]);
    expect(first.pagination.nextCursor?.createdAt).toContain('.123456');

    await insertPagedBotRequest('00000000-0000-4000-8000-000000000026', timestamp);

    const second = await caller.admin.botRequests.list({
      limit: 10,
      cursor: first.pagination.nextCursor ?? undefined,
    });
    expect(second.requests.map(row => row.id)).toEqual(ids.slice(5, 15).reverse());
    expect(second.pagination.nextCursor?.id).toBe(ids[5]);

    const third = await caller.admin.botRequests.list({
      limit: 10,
      cursor: second.pagination.nextCursor ?? undefined,
    });
    expect(third.requests.map(row => row.id)).toEqual(ids.slice(0, 5).reverse());
    expect(third.pagination.nextCursor).toBeNull();
  });

  it('rejects malformed cursors', async () => {
    const caller = await createSessionCallerForUser(adminUser.id);

    await expect(
      caller.admin.botRequests.list({
        limit: 10,
        cursor: {
          createdAt: '2026-12-01 12:00:00',
          id: '00000000-0000-4000-8000-000000000001',
        } as never,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.admin.botRequests.list({
        limit: 10,
        cursor: {
          createdAt: '2026-12-01T12:00:00.000000Z',
          id: 'not-a-uuid',
        } as never,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.admin.botRequests.list({
        limit: 10,
        cursor: {
          createdAt: '2026-12-01T12:00:00+16:00',
          id: '00000000-0000-4000-8000-000000000001',
        } as never,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('counts first-time users in the window and excludes users with prior history', async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const now = new Date();
    const startDate = new Date(now);
    startDate.setDate(startDate.getDate() - 7);
    const windowStartMs = Date.UTC(
      startDate.getUTCFullYear(),
      startDate.getUTCMonth(),
      startDate.getUTCDate()
    );
    const todayIso = now.toISOString();
    const threeDaysAgoIso = new Date(now.getTime() - 3 * DAY_MS).toISOString();
    const priorIso = new Date(now.getTime() - 10 * DAY_MS).toISOString();
    const windowStartIso = new Date(windowStartMs).toISOString();
    const beforeWindowIso = new Date(windowStartMs - 1).toISOString();

    const dateOf = (iso: string) => iso.slice(0, 10);

    async function insertFixtureUser() {
      const user = await insertTestUser({
        google_user_email: `new-users-per-day-${randomUUID()}@example.com`,
      });
      createdUserIds.push(user.id);
      return user;
    }

    async function insertRequestForUser(userId: string, createdAt: string) {
      const [row] = await db
        .insert(bot_requests)
        .values({
          created_by: userId,
          platform: 'slack',
          platform_thread_id: `slack:T1:C1:${randomUUID()}`,
          platform_message_id: `message-${randomUUID()}`,
          user_message: 'Run the task',
          status: 'pending',
          created_at: createdAt,
        })
        .returning({ id: bot_requests.id });
      if (!row) throw new Error('Failed to insert bot request fixture');
      createdBotRequestIds.push(row.id);
    }

    const caller = await createSessionCallerForUser(adminUser.id);
    const baseline = await caller.admin.botRequests.newUsersPerDay({ days: 7 });
    const baselineByDate = new Map(baseline.map(row => [row.date, row.newUsers]));

    const firstToday = await insertFixtureUser();
    const activeAcrossDays = await insertFixtureUser();
    const returningUser = await insertFixtureUser();
    const historicalOnly = await insertFixtureUser();
    const boundaryUser = await insertFixtureUser();
    const justBeforeWindow = await insertFixtureUser();

    await insertRequestForUser(firstToday.id, todayIso);
    await insertRequestForUser(activeAcrossDays.id, threeDaysAgoIso);
    await insertRequestForUser(activeAcrossDays.id, todayIso);
    await insertRequestForUser(returningUser.id, priorIso);
    await insertRequestForUser(returningUser.id, todayIso);
    await insertRequestForUser(historicalOnly.id, priorIso);
    await insertRequestForUser(boundaryUser.id, windowStartIso);
    await insertRequestForUser(justBeforeWindow.id, beforeWindowIso);

    const after = await caller.admin.botRequests.newUsersPerDay({ days: 7 });
    const afterByDate = new Map(after.map(row => [row.date, row.newUsers]));
    const delta = (date: string) => (afterByDate.get(date) ?? 0) - (baselineByDate.get(date) ?? 0);

    expect(delta(dateOf(todayIso))).toBe(1);
    expect(delta(dateOf(threeDaysAgoIso))).toBe(1);
    expect(delta(dateOf(windowStartIso))).toBe(1);
    expect(delta(dateOf(priorIso))).toBe(0);
    expect(delta(dateOf(beforeWindowIso))).toBe(0);
  });
});
