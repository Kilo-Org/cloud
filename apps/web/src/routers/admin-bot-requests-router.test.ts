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
});
