import { createSessionCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  bot_request_cloud_agent_sessions,
  bot_requests,
  kilocode_users,
  type User,
} from '@kilocode/db/schema';
import { inArray } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { buildNewUsersPerDayQuery } from './admin-bot-requests-router';

describe('adminBotRequestsRouter.getById', () => {
  let adminUser: User;
  const createdUserIds: string[] = [];
  const createdBotRequestIds: string[] = [];

  beforeEach(async () => {
    adminUser = await insertTestUser({
      google_user_email: `admin-bot-requests-${randomUUID()}@example.com`,
      is_admin: true,
    });
    createdUserIds.push(adminUser.id);
  });

  afterEach(async () => {
    if (createdBotRequestIds.length > 0) {
      await db.delete(bot_requests).where(inArray(bot_requests.id, createdBotRequestIds));
      createdBotRequestIds.length = 0;
    }
    if (createdUserIds.length > 0) {
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
      createdUserIds.length = 0;
    }
  });

  async function insertBotRequest(legacyCloudAgentSessionId: string | null) {
    const [row] = await db
      .insert(bot_requests)
      .values({
        created_by: adminUser.id,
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
