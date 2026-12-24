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

  async function insertBotRequest(
    legacyCloudAgentSessionId: string | null,
    overrides?: { created_by?: string; created_at?: string }
  ) {
    const [row] = await db
      .insert(bot_requests)
      .values({
        created_by: overrides?.created_by ?? adminUser.id,
        ...(overrides?.created_at ? { created_at: overrides.created_at } : {}),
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

  it('builds the new-users-per-day query bounded to the window and excluding returning users', () => {
    const startDate = new Date('2026-12-20T12:34:56.000Z');
    const query = buildNewUsersPerDayQuery(startDate).toSQL();

    expect(query.sql).toContain('WHERE "bot_requests"."created_at" >= DATE_TRUNC(\'day\'');
    expect(query.sql).toContain('NOT EXISTS');
    expect(query.sql).toContain('prior.created_at < DATE_TRUNC');
    expect(query.sql).toMatch(/GROUP BY "bot_requests"."created_by"/);
    expect(query.params).toContain(startDate.toISOString());
  });

  it('counts first-time users per day and excludes returning users with prior history', async () => {
    const createUser = async () => {
      const user = await insertTestUser({
        google_user_email: `new-users-per-day-${randomUUID()}@example.com`,
      });
      createdUserIds.push(user.id);
      return user;
    };

    const multiDayUser = await createUser();
    const returningUser = await createUser();
    const boundaryReturningUser = await createUser();
    const boundaryFirstTimeUser = await createUser();

    const input = { days: 365 };
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - input.days);
    const startOfDay = new Date(`${startDate.toISOString().slice(0, 10)}T00:00:00.000Z`);
    const dayMs = 24 * 60 * 60 * 1000;

    const multiDay = new Date(Date.now() - 311 * dayMs);
    const multiDayRepeat = new Date(Date.now() - 305 * dayMs);
    const returningInWindow = new Date(Date.now() - 307 * dayMs);
    const returningBeforeWindow = new Date(startOfDay.getTime() - 10 * dayMs);
    const boundaryAfterMidnight = new Date(startOfDay.getTime() + 5 * 60 * 1000);
    const boundaryBeforeMidnight = new Date(startOfDay.getTime() - 5 * 60 * 1000);

    await insertBotRequest(null, {
      created_by: multiDayUser.id,
      created_at: multiDay.toISOString(),
    });
    await insertBotRequest(null, {
      created_by: multiDayUser.id,
      created_at: multiDayRepeat.toISOString(),
    });
    await insertBotRequest(null, {
      created_by: returningUser.id,
      created_at: returningBeforeWindow.toISOString(),
    });
    await insertBotRequest(null, {
      created_by: returningUser.id,
      created_at: returningInWindow.toISOString(),
    });
    await insertBotRequest(null, {
      created_by: boundaryReturningUser.id,
      created_at: boundaryBeforeMidnight.toISOString(),
    });
    await insertBotRequest(null, {
      created_by: boundaryReturningUser.id,
      created_at: boundaryAfterMidnight.toISOString(),
    });
    await insertBotRequest(null, {
      created_by: boundaryFirstTimeUser.id,
      created_at: boundaryAfterMidnight.toISOString(),
    });

    const result = await (
      await createSessionCallerForUser(adminUser.id)
    ).admin.botRequests.newUsersPerDay(input);

    const countFor = (date: Date) =>
      result.find(row => row.date === date.toISOString().slice(0, 10))?.newUsers ?? 0;

    expect(countFor(multiDay)).toBeGreaterThanOrEqual(1);
    expect(countFor(multiDayRepeat)).toBe(0);
    expect(countFor(returningInWindow)).toBe(0);
    // A request just after start-of-day midnight counts for a first-time user,
    // but a user with any request strictly before midnight is returning and excluded.
    expect(countFor(boundaryAfterMidnight)).toBeGreaterThanOrEqual(1);
    expect(countFor(boundaryBeforeMidnight)).toBe(0);
    const chronological = result.map(row => row.date);
    expect(chronological).toEqual([...chronological].sort());
  });
});
