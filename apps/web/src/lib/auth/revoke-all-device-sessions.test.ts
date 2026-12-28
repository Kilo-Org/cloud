import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  device_refresh_tokens,
  device_session_realtime_closes,
  device_sessions,
  kilocode_users,
  user_activity_tokens,
  user_push_tokens,
} from '@kilocode/db/schema';
import { and, asc, eq, inArray } from 'drizzle-orm';
import {
  isDeviceSessionActive,
  resetDeviceSessionCacheForTest,
} from '@kilocode/web-shared/lib/auth/device-session-cache';
import { rotateRefreshToken } from './device-sessions';
import {
  SECRET_ROTATION_REVOKED_REASON,
  closeSecretRotationRevokedDeviceSessions,
  countLiveDeviceSessions,
  countSecretRotationRevokedSessions,
  revokeAllLiveDeviceSessions,
  summarizeSecretRotationRealtimeCloses,
} from './revoke-all-device-sessions';

jest.mock('./device-session-realtime', () => ({
  ...jest.requireActual('./device-session-realtime'),
  closeDeviceSessionRealtimeConnections: jest.fn(),
  scheduleDeviceSessionRealtimeClose: jest.fn().mockResolvedValue(undefined),
}));
import {
  closeDeviceSessionRealtimeConnections,
  emptyUnconfirmedDeviceClosures,
} from './device-session-realtime';

const mockCloseRealtime = jest.mocked(closeDeviceSessionRealtimeConnections);

const suffix = Date.now();
const userIds = [
  `test-revoke-all-a-${suffix}`,
  `test-revoke-all-b-${suffix}`,
  `test-revoke-all-bystander-${suffix}`,
];

const cutoff = new Date('2026-11-25T12:00:00.000Z');
const beforeCutoff = new Date(cutoff.getTime() - 60 * 60 * 1000).toISOString();
const afterCutoff = new Date(cutoff.getTime() + 1000).toISOString();
const earlierRevokedAt = '2026-11-01T00:00:00.000Z';

type Fixture = {
  liveApp: string[];
  liveDeviceAuth: string;
  alreadyRevoked: string;
  createdAfterCutoff: string;
};

async function insertSession(
  values: Partial<typeof device_sessions.$inferInsert> & {
    kilo_user_id: string;
  }
): Promise<string> {
  const [row] = await db
    .insert(device_sessions)
    .values({ created_at: beforeCutoff, last_seen_at: beforeCutoff, ...values })
    .returning({ id: device_sessions.id });
  if (!row) throw new Error('insert failed');
  return row.id;
}

async function readSessions() {
  return db
    .select({
      id: device_sessions.id,
      revoked_at: device_sessions.revoked_at,
      revoked_reason: device_sessions.revoked_reason,
    })
    .from(device_sessions)
    .where(inArray(device_sessions.kilo_user_id, userIds))
    .orderBy(asc(device_sessions.id));
}

function byId(rows: Awaited<ReturnType<typeof readSessions>>, id: string) {
  const row = rows.find(r => r.id === id);
  if (!row) throw new Error(`session ${id} not found`);
  return row;
}

describe('revokeAllLiveDeviceSessions', () => {
  let fixture: Fixture;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockCloseRealtime.mockReset().mockResolvedValue(emptyUnconfirmedDeviceClosures());
    resetDeviceSessionCacheForTest();
    await db.insert(kilocode_users).values(
      userIds.map(id => ({
        id,
        google_user_email: `${id}@example.com`,
        google_user_name: 'Test User',
        google_user_image_url: 'https://example.com/avatar.jpg',
        stripe_customer_id: `cus_${id}`,
      }))
    );

    const [userA, userB] = userIds;
    fixture = {
      liveApp: [
        await insertSession({ kilo_user_id: userA }),
        await insertSession({ kilo_user_id: userA }),
        await insertSession({ kilo_user_id: userB }),
        await insertSession({ kilo_user_id: userB }),
      ],
      liveDeviceAuth: await insertSession({
        kilo_user_id: userA,
        device_auth_request_id: randomUUID(),
      }),
      alreadyRevoked: await insertSession({
        kilo_user_id: userB,
        revoked_at: earlierRevokedAt,
        revoked_reason: 'logout',
      }),
      createdAfterCutoff: await insertSession({
        kilo_user_id: userA,
        created_at: afterCutoff,
        last_seen_at: afterCutoff,
      }),
    };
  });

  afterEach(async () => {
    await db
      .delete(device_session_realtime_closes)
      .where(inArray(device_session_realtime_closes.kilo_user_id, userIds));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
  });

  test('dry-run counts split app and device-auth sessions and change nothing', async () => {
    const before = await readSessions();

    const counts = await countLiveDeviceSessions(cutoff);

    expect(counts).toEqual({ app: 4, deviceAuth: 1, total: 5 });
    expect(await readSessions()).toEqual(before);
    expect(await countSecretRotationRevokedSessions()).toBe(0);
  });

  test('revokes every live session before the cutoff in batches and leaves the rest unchanged', async () => {
    const batches: number[] = [];

    const result = await revokeAllLiveDeviceSessions({
      createdBefore: cutoff,
      batchSize: 2,
      onBatch: ({ revokedInBatch }) => batches.push(revokedInBatch),
    });

    expect(result).toEqual({
      revoked: 5,
      batches: 3,
      realtimeClosesEnqueued: 0,
      unconfirmedRealtimeClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    expect(batches).toEqual([2, 2, 1]);

    const rows = await readSessions();
    for (const id of [...fixture.liveApp, fixture.liveDeviceAuth]) {
      const row = byId(rows, id);
      expect(row.revoked_at).not.toBeNull();
      expect(row.revoked_reason).toBe(SECRET_ROTATION_REVOKED_REASON);
    }

    const alreadyRevoked = byId(rows, fixture.alreadyRevoked);
    expect(alreadyRevoked.revoked_reason).toBe('logout');
    expect(new Date(alreadyRevoked.revoked_at ?? '').toISOString()).toBe(earlierRevokedAt);

    const afterCutoffRow = byId(rows, fixture.createdAfterCutoff);
    expect(afterCutoffRow.revoked_at).toBeNull();
    expect(afterCutoffRow.revoked_reason).toBeNull();

    expect(await countLiveDeviceSessions(cutoff)).toEqual({ app: 0, deviceAuth: 0, total: 0 });
    expect(await countSecretRotationRevokedSessions()).toBe(5);
  });

  test('a rerun is a no-op', async () => {
    await revokeAllLiveDeviceSessions({ createdBefore: cutoff });
    const afterFirstRun = await readSessions();

    const rerun = await revokeAllLiveDeviceSessions({ createdBefore: cutoff });

    expect(rerun).toEqual({
      revoked: 0,
      batches: 0,
      realtimeClosesEnqueued: 0,
      unconfirmedRealtimeClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    expect(await readSessions()).toEqual(afterFirstRun);
  });

  test('refresh after the revocation returns SESSION_REVOKED', async () => {
    const [sessionId] = fixture.liveApp;
    const refreshToken = `rt_${randomBytes(32).toString('base64url')}`;
    await db.insert(device_refresh_tokens).values({
      token_hash: createHash('sha256').update(refreshToken).digest('hex'),
      device_session_id: sessionId,
      expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    });

    await revokeAllLiveDeviceSessions({ createdBefore: cutoff });

    const result = await rotateRefreshToken(refreshToken);
    expect(result).toEqual({ ok: false, error: 'SESSION_REVOKED' });
  });

  test('drops the cached active answer in the revoking process', async () => {
    const [sessionId] = fixture.liveApp;
    const [userId] = userIds;
    expect(await isDeviceSessionActive(sessionId, userId, async () => true)).toBe(true);

    await revokeAllLiveDeviceSessions({ createdBefore: cutoff });

    expect(await isDeviceSessionActive(sessionId, userId, async () => false)).toBe(false);
  });

  test('awaits a direct realtime close for every revoked session, with no request scope', async () => {
    // Regression: scheduling the close through `after()` silently no-ops
    // when the secret-rotation script runs outside a request scope, so
    // realtime sockets stayed open. The bulk revoke must close directly.
    await revokeAllLiveDeviceSessions({ createdBefore: cutoff });

    const closedSessionIds = mockCloseRealtime.mock.calls
      .map(([arg]) => arg.deviceSessionId)
      .sort();
    expect(closedSessionIds).toEqual([...fixture.liveApp, fixture.liveDeviceAuth].sort());
    const expectedUserBySession = new Map<string, string>([
      [fixture.liveApp[0] as string, userIds[0] as string],
      [fixture.liveApp[1] as string, userIds[0] as string],
      [fixture.liveApp[2] as string, userIds[1] as string],
      [fixture.liveApp[3] as string, userIds[1] as string],
      [fixture.liveDeviceAuth, userIds[0] as string],
    ]);
    for (const [arg] of mockCloseRealtime.mock.calls) {
      expect(expectedUserBySession.get(arg.deviceSessionId as string)).toBe(arg.kiloUserId);
    }
  });

  test('clears legacy delivery rows on revocation', async () => {
    const [userA, _userB, bystander] = userIds;
    const legacyPush = `rotation-legacy-push-${randomUUID()}`;
    const utsPush = `rotation-uts-push-${randomUUID()}`;
    const bystanderPush = `rotation-bystander-push-${randomUUID()}`;
    const legacyActivity = `rotation-legacy-activity-${randomUUID()}`;
    const utsActivity = `rotation-uts-activity-${randomUUID()}`;
    const grantWidget = `rotation-grant-widget-${randomUUID()}`;
    const retiredWidget = `rotation-retired-widget-${randomUUID()}`;
    const bystanderActivity = `rotation-bystander-activity-${randomUUID()}`;
    await db.insert(user_push_tokens).values([
      { user_id: userA as string, token: legacyPush, platform: 'ios' },
      { user_id: userA as string, token: utsPush, platform: 'ios', uts_sid: 'uts-session' },
      { user_id: bystander as string, token: bystanderPush, platform: 'ios' },
    ]);
    await db.insert(user_activity_tokens).values([
      {
        user_id: userA as string,
        token: legacyActivity,
        kind: 'ios_activity',
        platform: 'ios',
      },
      {
        user_id: userA as string,
        token: utsActivity,
        kind: 'ios_push_to_start',
        platform: 'ios',
        uts_sid: 'uts-session',
      },
      {
        user_id: userA as string,
        token: grantWidget,
        kind: 'ios_widget',
        platform: 'ios',
        grant_id: 'grant-1',
      },
      {
        user_id: userA as string,
        token: retiredWidget,
        kind: 'ios_widget',
        platform: 'ios',
        retired_at: new Date().toISOString(),
        operation_sequence: 5,
      },
      {
        user_id: bystander as string,
        token: bystanderActivity,
        kind: 'ios_activity',
        platform: 'ios',
      },
    ]);

    await revokeAllLiveDeviceSessions({ createdBefore: cutoff, batchSize: 2 });

    const pushes = await db
      .select({ token: user_push_tokens.token })
      .from(user_push_tokens)
      .where(inArray(user_push_tokens.user_id, [userA as string, bystander as string]));
    expect(pushes.map(row => row.token).sort()).toEqual([utsPush, bystanderPush].sort());
    const activities = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(inArray(user_activity_tokens.user_id, [userA as string, bystander as string]));
    expect(activities.map(row => row.token).sort()).toEqual(
      [utsActivity, grantWidget, retiredWidget, bystanderActivity].sort()
    );
  });

  test('clears legacy delivery rows when enqueueing revocation closes', async () => {
    const [userA, _userB, bystander] = userIds;
    const legacyPush = `enqueue-legacy-push-${randomUUID()}`;
    const utsPush = `enqueue-uts-push-${randomUUID()}`;
    const legacyActivity = `enqueue-legacy-activity-${randomUUID()}`;
    const utsActivity = `enqueue-uts-activity-${randomUUID()}`;
    const grantWidget = `enqueue-grant-widget-${randomUUID()}`;
    const retiredWidget = `enqueue-retired-widget-${randomUUID()}`;
    const bystanderPush = `enqueue-bystander-push-${randomUUID()}`;
    await db.insert(user_push_tokens).values([
      { user_id: userA as string, token: legacyPush, platform: 'ios' },
      { user_id: userA as string, token: utsPush, platform: 'ios', uts_sid: 'uts-session' },
      { user_id: bystander as string, token: bystanderPush, platform: 'ios' },
    ]);
    await db.insert(user_activity_tokens).values([
      { user_id: userA as string, token: legacyActivity, kind: 'ios_activity', platform: 'ios' },
      {
        user_id: userA as string,
        token: utsActivity,
        kind: 'ios_push_to_start',
        platform: 'ios',
        uts_sid: 'uts-session',
      },
      {
        user_id: userA as string,
        token: grantWidget,
        kind: 'ios_widget',
        platform: 'ios',
        grant_id: 'grant-1',
      },
      {
        user_id: userA as string,
        token: retiredWidget,
        kind: 'ios_widget',
        platform: 'ios',
        retired_at: new Date().toISOString(),
        operation_sequence: 5,
      },
    ]);

    const result = await revokeAllLiveDeviceSessions({
      createdBefore: cutoff,
      batchSize: 2,
      realtimeClose: 'enqueue',
    });
    expect(result.revoked).toBe(5);
    expect(result.realtimeClosesEnqueued).toBe(10);

    const pushes = await db
      .select({ token: user_push_tokens.token })
      .from(user_push_tokens)
      .where(inArray(user_push_tokens.user_id, [userA as string, bystander as string]));
    expect(pushes.map(row => row.token).sort()).toEqual([utsPush, bystanderPush].sort());
    const activities = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, userA as string));
    expect(activities.map(row => row.token).sort()).toEqual(
      [utsActivity, grantWidget, retiredWidget].sort()
    );
  });

  test('counts unconfirmed realtime closes per receiver across revocation batches', async () => {
    mockCloseRealtime
      .mockResolvedValue({ 'session-ingest': 1, 'event-service': 0 })
      .mockResolvedValueOnce({ 'session-ingest': 1, 'event-service': 1 });

    await expect(
      revokeAllLiveDeviceSessions({ createdBefore: cutoff, batchSize: 2 })
    ).resolves.toEqual({
      revoked: 5,
      batches: 3,
      realtimeClosesEnqueued: 0,
      unconfirmedRealtimeClosures: { 'session-ingest': 5, 'event-service': 1 },
    });
  });

  test('retries realtime closes for already-revoked secret-rotation sessions only', async () => {
    await revokeAllLiveDeviceSessions({ createdBefore: cutoff });
    jest.clearAllMocks();
    mockCloseRealtime.mockReset().mockResolvedValue(emptyUnconfirmedDeviceClosures());

    const result = await closeSecretRotationRevokedDeviceSessions({
      createdBefore: cutoff,
      batchSize: 2,
    });

    expect(result).toEqual({
      scanned: 5,
      batches: 3,
      realtimeClosesEnqueued: 0,
      unconfirmedRealtimeClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    const closedSessionIds = mockCloseRealtime.mock.calls
      .map(([arg]) => arg.deviceSessionId)
      .sort();
    // The logout-revoked session and the after-cutoff live session are excluded.
    expect(closedSessionIds).toEqual([...fixture.liveApp, fixture.liveDeviceAuth].sort());
    expect(await countLiveDeviceSessions(cutoff)).toEqual({ app: 0, deviceAuth: 0, total: 0 });
  });

  test('counts unconfirmed closes when retrying already-revoked sessions', async () => {
    await revokeAllLiveDeviceSessions({ createdBefore: cutoff });
    mockCloseRealtime.mockReset().mockResolvedValue({ 'session-ingest': 1, 'event-service': 0 });

    await expect(
      closeSecretRotationRevokedDeviceSessions({ createdBefore: cutoff, batchSize: 2 })
    ).resolves.toEqual({
      scanned: 5,
      batches: 3,
      realtimeClosesEnqueued: 0,
      unconfirmedRealtimeClosures: { 'session-ingest': 5, 'event-service': 0 },
    });
  });

  test("realtimeClose: 'skip' revokes without closes and one later pass closes each session once", async () => {
    const [sessionId] = fixture.liveApp;
    const [userId] = userIds;
    expect(
      await isDeviceSessionActive(sessionId as string, userId as string, async () => true)
    ).toBe(true);

    const result = await revokeAllLiveDeviceSessions({
      createdBefore: cutoff,
      batchSize: 2,
      realtimeClose: 'skip',
    });

    expect(result).toEqual({
      revoked: 5,
      batches: 3,
      realtimeClosesEnqueued: 0,
      unconfirmedRealtimeClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    expect(mockCloseRealtime).not.toHaveBeenCalled();
    // The local cache answer is still dropped in this process.
    expect(
      await isDeviceSessionActive(sessionId as string, userId as string, async () => false)
    ).toBe(false);
    const rows = await readSessions();
    for (const id of [...fixture.liveApp, fixture.liveDeviceAuth]) {
      expect(byId(rows, id).revoked_reason).toBe(SECRET_ROTATION_REVOKED_REASON);
    }

    const closed = await closeSecretRotationRevokedDeviceSessions({
      createdBefore: cutoff,
      batchSize: 2,
    });
    expect(closed).toEqual({
      scanned: 5,
      batches: 3,
      realtimeClosesEnqueued: 0,
      unconfirmedRealtimeClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    const closedSessionIds = mockCloseRealtime.mock.calls
      .map(([arg]) => arg.deviceSessionId)
      .sort();
    expect(closedSessionIds).toEqual([...fixture.liveApp, fixture.liveDeviceAuth].sort());
  });

  test("realtimeClose: 'enqueue' writes outbox rows for both receivers and sends nothing", async () => {
    // Regression for the prod-operator cutover: the runner holds no service
    // credentials, so apply must enqueue durable closes under the lease and
    // never call the direct send path.
    const result = await revokeAllLiveDeviceSessions({
      createdBefore: cutoff,
      batchSize: 2,
      realtimeClose: 'enqueue',
    });

    expect(result).toEqual({
      revoked: 5,
      batches: 3,
      realtimeClosesEnqueued: 10,
      unconfirmedRealtimeClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    expect(mockCloseRealtime).not.toHaveBeenCalled();

    const closes = await db
      .select({
        deviceSessionId: device_session_realtime_closes.device_session_id,
        receiver: device_session_realtime_closes.receiver,
        status: device_session_realtime_closes.status,
      })
      .from(device_session_realtime_closes)
      .where(inArray(device_session_realtime_closes.kilo_user_id, userIds));
    expect(closes).toHaveLength(10);
    expect(new Set(closes.map(row => row.deviceSessionId))).toEqual(
      new Set([...fixture.liveApp, fixture.liveDeviceAuth])
    );
    expect(new Set(closes.map(row => row.receiver))).toEqual(
      new Set(['session-ingest', 'event-service'])
    );
    expect(closes.every(row => row.status === 'pending')).toBe(true);

    // The retry pass in enqueue mode dedupes against the active rows.
    const retry = await closeSecretRotationRevokedDeviceSessions({
      createdBefore: cutoff,
      batchSize: 2,
      realtimeClose: 'enqueue',
    });
    expect(retry).toEqual({
      scanned: 5,
      batches: 3,
      realtimeClosesEnqueued: 0,
      unconfirmedRealtimeClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    expect(mockCloseRealtime).not.toHaveBeenCalled();

    await expect(summarizeSecretRotationRealtimeCloses(cutoff)).resolves.toEqual({
      sessions: 5,
      coveredTuples: 10,
      pending: 10,
      sending: 0,
      delivered: 0,
      failed: 0,
    });
  });

  test('summary and retry enqueue use the latest row per tuple, not historical failures', async () => {
    // Regression: counting every historical failed row made the
    // --require-realtime-close gate unpassable after a successful retry,
    // and the retry pass re-enqueued already-delivered tuples.
    await revokeAllLiveDeviceSessions({
      createdBefore: cutoff,
      batchSize: 2,
      realtimeClose: 'enqueue',
    });
    const [sessionId, userId] = [fixture.liveApp[0] as string, userIds[0] as string];
    const tuple = (receiver: string) =>
      and(
        eq(device_session_realtime_closes.device_session_id, sessionId),
        eq(device_session_realtime_closes.receiver, receiver)
      );
    // session-ingest: a historical failed row superseded by a delivered row.
    await db
      .update(device_session_realtime_closes)
      .set({ status: 'failed', created_at: '2026-11-20T00:00:00.000Z' })
      .where(tuple('session-ingest'));
    await db.insert(device_session_realtime_closes).values({
      kilo_user_id: userId,
      device_session_id: sessionId,
      receiver: 'session-ingest',
      status: 'delivered',
      created_at: '2026-11-21T00:00:00.000Z',
      delivered_at: '2026-11-21T00:00:00.000Z',
    });
    // event-service: the latest (only) row is failed, so it still needs a retry.
    await db
      .update(device_session_realtime_closes)
      .set({ status: 'failed' })
      .where(tuple('event-service'));

    await expect(summarizeSecretRotationRealtimeCloses(cutoff)).resolves.toEqual({
      sessions: 5,
      coveredTuples: 10,
      pending: 8,
      sending: 0,
      delivered: 1,
      failed: 1,
    });

    // Only the latest-failed tuple is re-enqueued; the delivered tuple and
    // the pending tuples gain no redundant rows.
    const retry = await closeSecretRotationRevokedDeviceSessions({
      createdBefore: cutoff,
      batchSize: 2,
      realtimeClose: 'enqueue',
    });
    expect(retry.realtimeClosesEnqueued).toBe(1);

    // The fresh pending row is now the failed tuple's latest, so the gate clears.
    await expect(summarizeSecretRotationRealtimeCloses(cutoff)).resolves.toEqual({
      sessions: 5,
      coveredTuples: 10,
      pending: 9,
      sending: 0,
      delivered: 1,
      failed: 0,
    });
  });

  test('rejects a non-positive batch size', async () => {
    await expect(
      revokeAllLiveDeviceSessions({ createdBefore: cutoff, batchSize: 0 })
    ).rejects.toThrow('batchSize must be a positive integer');
  });
});
