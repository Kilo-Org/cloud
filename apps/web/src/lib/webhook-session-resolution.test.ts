import { db } from '@kilocode/web-shared/lib/drizzle';
import { cliSessions, cli_sessions_v2 } from '@kilocode/db/schema';
import { inArray } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { resolveCloudAgentSessionIds } from './webhook-session-resolution';

describe('resolveCloudAgentSessionIds', () => {
  const testUserId = `test-user-webhook-res-${crypto.randomUUID()}`;
  const v1SessionIds: string[] = [];
  const v2SessionIds: string[] = [];

  beforeAll(async () => {
    await insertTestUser({ id: testUserId });
  });

  afterAll(async () => {
    if (v2SessionIds.length > 0) {
      await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.session_id, v2SessionIds));
    }
    if (v1SessionIds.length > 0) {
      await db.delete(cliSessions).where(inArray(cliSessions.session_id, v1SessionIds));
    }
  });

  it('returns empty map for empty input', async () => {
    const result = await resolveCloudAgentSessionIds([]);
    expect(result).toEqual(new Map());
  });

  it('returns empty map when IDs are not found in v2', async () => {
    const result = await resolveCloudAgentSessionIds([crypto.randomUUID(), crypto.randomUUID()]);
    expect(result.size).toBe(0);
  });

  it('leaves v1-only rows unresolved by default and resolves them with includeLegacyV1', async () => {
    const cloudId1 = crypto.randomUUID();
    const cloudId2 = crypto.randomUUID();

    const [s1] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: testUserId,
        title: 'v1 session 1',
        cloud_agent_session_id: cloudId1,
      })
      .returning({ session_id: cliSessions.session_id });

    const [s2] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: testUserId,
        title: 'v1 session 2',
        cloud_agent_session_id: cloudId2,
      })
      .returning({ session_id: cliSessions.session_id });

    v1SessionIds.push(s1.session_id, s2.session_id);

    const defaultResult = await resolveCloudAgentSessionIds([cloudId1, cloudId2]);
    expect(defaultResult.size).toBe(0);

    const legacyResult = await resolveCloudAgentSessionIds([cloudId1, cloudId2], {
      includeLegacyV1: true,
    });
    expect(legacyResult.size).toBe(2);
    expect(legacyResult.get(cloudId1)).toBe(s1.session_id);
    expect(legacyResult.get(cloudId2)).toBe(s2.session_id);
  });

  it('resolves only the v2 id by default and both ids with includeLegacyV1', async () => {
    const cloudIdV1 = crypto.randomUUID();
    const cloudIdV2 = crypto.randomUUID();

    const [s1] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: testUserId,
        title: 'v1 session mixed',
        cloud_agent_session_id: cloudIdV1,
      })
      .returning({ session_id: cliSessions.session_id });
    v1SessionIds.push(s1.session_id);

    const v2SessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: v2SessionId,
      kilo_user_id: testUserId,
      cloud_agent_session_id: cloudIdV2,
    });
    v2SessionIds.push(v2SessionId);

    const defaultResult = await resolveCloudAgentSessionIds([cloudIdV1, cloudIdV2]);
    expect(defaultResult.size).toBe(1);
    expect(defaultResult.has(cloudIdV1)).toBe(false);
    expect(defaultResult.get(cloudIdV2)).toBe(v2SessionId);

    const legacyResult = await resolveCloudAgentSessionIds([cloudIdV1, cloudIdV2], {
      includeLegacyV1: true,
    });
    expect(legacyResult.size).toBe(2);
    expect(legacyResult.get(cloudIdV1)).toBe(s1.session_id);
    expect(legacyResult.get(cloudIdV2)).toBe(v2SessionId);
  });

  it('does not let a legacy-only resolution shadow a later v2 row', async () => {
    const cloudId = crypto.randomUUID();

    const [legacySession] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: testUserId,
        title: 'v1 before v2',
        cloud_agent_session_id: cloudId,
      })
      .returning({ session_id: cliSessions.session_id });
    v1SessionIds.push(legacySession.session_id);

    const legacyResult = await resolveCloudAgentSessionIds([cloudId], {
      includeLegacyV1: true,
    });
    expect(legacyResult.get(cloudId)).toBe(legacySession.session_id);

    const v2SessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: v2SessionId,
      kilo_user_id: testUserId,
      cloud_agent_session_id: cloudId,
    });
    v2SessionIds.push(v2SessionId);

    const refreshed = await resolveCloudAgentSessionIds([cloudId], {
      includeLegacyV1: true,
    });
    expect(refreshed.get(cloudId)).toBe(v2SessionId);
  });

  it('prefers the v2 session_id over the v1 row even with includeLegacyV1', async () => {
    const sharedCloudId = crypto.randomUUID();

    const [v1Session] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: testUserId,
        title: 'v1 priority session',
        cloud_agent_session_id: sharedCloudId,
      })
      .returning({ session_id: cliSessions.session_id });
    v1SessionIds.push(v1Session.session_id);

    const v2SessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: v2SessionId,
      kilo_user_id: testUserId,
      cloud_agent_session_id: sharedCloudId,
    });
    v2SessionIds.push(v2SessionId);

    const defaultResult = await resolveCloudAgentSessionIds([sharedCloudId]);
    expect(defaultResult.size).toBe(1);
    expect(defaultResult.get(sharedCloudId)).toBe(v2SessionId);

    const legacyResult = await resolveCloudAgentSessionIds([sharedCloudId], {
      includeLegacyV1: true,
    });
    expect(legacyResult.size).toBe(1);
    expect(legacyResult.get(sharedCloudId)).toBe(v2SessionId);
  });
});
