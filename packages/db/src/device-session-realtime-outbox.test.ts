import { afterAll, afterEach, describe, expect, it } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';

import { createDrizzleClient } from './client';
import { computeDatabaseUrl } from './database-url';
import {
  DEVICE_SESSION_REALTIME_CLOSE_MAX_ATTEMPTS,
  boundRealtimeCloseReason,
  claimDueDeviceSessionRealtimeCloses,
  enqueueDeviceSessionRealtimeCloses,
  markDeviceSessionRealtimeCloseDelivered,
  markDeviceSessionRealtimeCloseRetryOrFailed,
  purgeTerminalDeviceSessionRealtimeCloses,
  reclaimStaleDeviceSessionRealtimeCloses,
} from './device-session-realtime-outbox';
import { device_session_realtime_closes } from './schema';

const outboxTestDb = createDrizzleClient({
  connectionString: computeDatabaseUrl(),
  poolConfig: { application_name: 'db-realtime-outbox-test', max: 1 },
});

afterAll(async () => {
  await outboxTestDb.pool.end();
});

const kiloUserId = `test-realtime-outbox-${crypto.randomUUID()}`;

afterEach(async () => {
  await outboxTestDb.db
    .delete(device_session_realtime_closes)
    .where(eq(device_session_realtime_closes.kilo_user_id, kiloUserId));
});

describe('device-session realtime close outbox', () => {
  it('dedupes active closes on the partial unique index', async () => {
    const deviceSessionId = crypto.randomUUID();

    const first = await enqueueDeviceSessionRealtimeCloses(outboxTestDb.db, [
      { kiloUserId, deviceSessionId, receiver: 'session-ingest' },
      { kiloUserId, deviceSessionId, receiver: 'event-service' },
    ]);
    expect(first).toHaveLength(2);

    // A repeated revocation of the same session inserts no duplicate rows.
    const second = await enqueueDeviceSessionRealtimeCloses(outboxTestDb.db, [
      { kiloUserId, deviceSessionId, receiver: 'session-ingest' },
      { kiloUserId, deviceSessionId, receiver: 'event-service' },
      // A user-wide close is a distinct tuple from the per-session closes.
      { kiloUserId, deviceSessionId: null, receiver: 'session-ingest' },
    ]);
    expect(second).toHaveLength(1);
    expect(second[0]?.device_session_id).toBeNull();

    // Two user-wide enqueues for the null-session tuple also dedupe.
    const third = await enqueueDeviceSessionRealtimeCloses(outboxTestDb.db, [
      { kiloUserId, deviceSessionId: null, receiver: 'session-ingest' },
    ]);
    expect(third).toHaveLength(0);
  });

  it('enqueues a new pending close while an earlier close is sending', async () => {
    const [first] = await enqueueDeviceSessionRealtimeCloses(outboxTestDb.db, [
      { kiloUserId, deviceSessionId: null, receiver: 'session-ingest' },
    ]);
    if (!first) throw new Error('first enqueue failed');
    const claimed = await claimDueDeviceSessionRealtimeCloses(outboxTestDb.db, 100);
    expect(claimed.some(row => row.id === first.id && row.status === 'sending')).toBe(true);

    const [second] = await enqueueDeviceSessionRealtimeCloses(outboxTestDb.db, [
      { kiloUserId, deviceSessionId: null, receiver: 'session-ingest' },
    ]);
    expect(second).toBeDefined();
    expect(second?.id).not.toBe(first.id);
    expect(second?.status).toBe('pending');

    const [duplicate] = await enqueueDeviceSessionRealtimeCloses(outboxTestDb.db, [
      { kiloUserId, deviceSessionId: null, receiver: 'session-ingest' },
    ]);
    expect(duplicate).toBeUndefined();
  });

  it('deletes a superseded sending row when retry conflicts with a pending row', async () => {
    const deviceSessionId = crypto.randomUUID();
    const [first] = await enqueueDeviceSessionRealtimeCloses(outboxTestDb.db, [
      { kiloUserId, deviceSessionId, receiver: 'session-ingest' },
    ]);
    if (!first) throw new Error('first enqueue failed');
    await claimDueDeviceSessionRealtimeCloses(outboxTestDb.db, 100);
    const [claimed] = await outboxTestDb.db
      .select()
      .from(device_session_realtime_closes)
      .where(eq(device_session_realtime_closes.id, first.id));
    if (!claimed?.claimed_at) throw new Error('row was not claimed');

    const [pending] = await enqueueDeviceSessionRealtimeCloses(outboxTestDb.db, [
      { kiloUserId, deviceSessionId, receiver: 'session-ingest' },
    ]);
    if (!pending) throw new Error('pending follow-up was not enqueued');

    const marked = await markDeviceSessionRealtimeCloseRetryOrFailed(outboxTestDb.db, {
      id: claimed.id,
      claimedAt: claimed.claimed_at,
      reason: 'network',
    });
    expect(marked?.outcome).toBe('retried');
    expect(marked?.row.id).toBe(claimed.id);

    const remaining = await outboxTestDb.db
      .select({ id: device_session_realtime_closes.id })
      .from(device_session_realtime_closes)
      .where(eq(device_session_realtime_closes.kilo_user_id, kiloUserId));
    expect(remaining.map(row => row.id)).toEqual([pending.id]);
  });

  it('reclaims only the newest stale sending row per tuple and prunes stale duplicates', async () => {
    const deviceSessionId = crypto.randomUUID();
    const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const inserted = await outboxTestDb.db
      .insert(device_session_realtime_closes)
      .values([
        {
          kilo_user_id: kiloUserId,
          device_session_id: deviceSessionId,
          receiver: 'session-ingest',
          status: 'sending',
          claimed_at: stale,
          created_at: new Date(Date.now() - 3000).toISOString(),
        },
        {
          kilo_user_id: kiloUserId,
          device_session_id: deviceSessionId,
          receiver: 'session-ingest',
          status: 'sending',
          claimed_at: stale,
          created_at: new Date(Date.now() - 2000).toISOString(),
        },
        {
          kilo_user_id: kiloUserId,
          device_session_id: deviceSessionId,
          receiver: 'session-ingest',
          status: 'sending',
          claimed_at: stale,
          created_at: new Date(Date.now() - 1000).toISOString(),
        },
      ])
      .returning();
    const newest = inserted.reduce((left, right) =>
      left.created_at > right.created_at ? left : right
    );

    const reclaimed = await reclaimStaleDeviceSessionRealtimeCloses(outboxTestDb.db);
    expect(reclaimed.map(row => row.id)).toEqual([newest.id]);

    const remaining = await outboxTestDb.db
      .select()
      .from(device_session_realtime_closes)
      .where(eq(device_session_realtime_closes.kilo_user_id, kiloUserId));
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.id).toBe(newest.id);
    expect(remaining[0]?.status).toBe('pending');
  });

  it('deletes stale sending rows when a pending row already exists for the tuple', async () => {
    const deviceSessionId = crypto.randomUUID();
    const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await outboxTestDb.db.insert(device_session_realtime_closes).values([
      {
        kilo_user_id: kiloUserId,
        device_session_id: deviceSessionId,
        receiver: 'session-ingest',
        status: 'pending',
      },
      {
        kilo_user_id: kiloUserId,
        device_session_id: deviceSessionId,
        receiver: 'session-ingest',
        status: 'sending',
        claimed_at: stale,
      },
      {
        kilo_user_id: kiloUserId,
        device_session_id: deviceSessionId,
        receiver: 'session-ingest',
        status: 'sending',
        claimed_at: stale,
      },
    ]);

    const reclaimed = await reclaimStaleDeviceSessionRealtimeCloses(outboxTestDb.db);
    expect(reclaimed).toHaveLength(0);

    const remaining = await outboxTestDb.db
      .select({ status: device_session_realtime_closes.status })
      .from(device_session_realtime_closes)
      .where(eq(device_session_realtime_closes.kilo_user_id, kiloUserId));
    expect(remaining).toEqual([{ status: 'pending' }]);
  });

  it('fences delivery marks on claimed_at', async () => {
    const deviceSessionId = crypto.randomUUID();
    await enqueueDeviceSessionRealtimeCloses(outboxTestDb.db, [
      { kiloUserId, deviceSessionId, receiver: 'session-ingest' },
    ]);

    const claimed = await claimDueDeviceSessionRealtimeCloses(outboxTestDb.db, 10);
    const row = claimed.find(r => r.device_session_id === deviceSessionId);
    if (!row?.claimed_at) throw new Error('claim did not stamp claimed_at');

    // A stale sender with the wrong claim token cannot mark the row.
    const stale = await markDeviceSessionRealtimeCloseDelivered(outboxTestDb.db, {
      id: row.id,
      claimedAt: '2000-01-01T00:00:00.000Z',
    });
    expect(stale).toBeNull();

    const delivered = await markDeviceSessionRealtimeCloseDelivered(outboxTestDb.db, {
      id: row.id,
      claimedAt: row.claimed_at,
    });
    expect(delivered?.status).toBe('delivered');

    // After delivery a fresh enqueue for the same tuple is allowed again.
    const reEnqueued = await enqueueDeviceSessionRealtimeCloses(outboxTestDb.db, [
      { kiloUserId, deviceSessionId, receiver: 'session-ingest' },
    ]);
    expect(reEnqueued).toHaveLength(1);
  });

  it('backs off to pending, then fails terminally at MAX_ATTEMPTS', async () => {
    const deviceSessionId = crypto.randomUUID();
    await enqueueDeviceSessionRealtimeCloses(outboxTestDb.db, [
      { kiloUserId, deviceSessionId, receiver: 'event-service' },
    ]);

    // First retry: back to pending with a future backoff deadline.
    let claimed = await claimDueDeviceSessionRealtimeCloses(outboxTestDb.db, 10);
    let row = claimed.find(r => r.device_session_id === deviceSessionId);
    if (!row?.claimed_at) throw new Error('claim did not stamp claimed_at');
    const retried = await markDeviceSessionRealtimeCloseRetryOrFailed(outboxTestDb.db, {
      id: row.id,
      claimedAt: row.claimed_at,
      reason: 'network',
    });
    expect(retried?.outcome).toBe('retried');
    expect(retried?.row.status).toBe('pending');
    expect(retried?.row.attempts).toBe(1);
    expect(retried?.row.next_attempt_at).not.toBeNull();
    expect(retried?.row.last_error).toBe('network');

    // Jump to the attempt before the cap and make the row due again.
    await outboxTestDb.db
      .update(device_session_realtime_closes)
      .set({
        attempts: DEVICE_SESSION_REALTIME_CLOSE_MAX_ATTEMPTS - 1,
        next_attempt_at: null,
      })
      .where(eq(device_session_realtime_closes.id, row.id));

    claimed = await claimDueDeviceSessionRealtimeCloses(outboxTestDb.db, 10);
    row = claimed.find(r => r.device_session_id === deviceSessionId);
    if (!row?.claimed_at) throw new Error('re-claim did not stamp claimed_at');
    const failed = await markDeviceSessionRealtimeCloseRetryOrFailed(outboxTestDb.db, {
      id: row.id,
      claimedAt: row.claimed_at,
      reason: 'timeout',
    });
    expect(failed?.outcome).toBe('failed');
    expect(failed?.row.status).toBe('failed');
    expect(failed?.row.attempts).toBe(DEVICE_SESSION_REALTIME_CLOSE_MAX_ATTEMPTS);
    expect(failed?.row.next_attempt_at).toBeNull();
    expect(failed?.row.last_error).toBe('timeout');
  });

  it('reclaims stale sending claims back to pending', async () => {
    const deviceSessionId = crypto.randomUUID();
    await enqueueDeviceSessionRealtimeCloses(outboxTestDb.db, [
      { kiloUserId, deviceSessionId, receiver: 'session-ingest' },
    ]);
    const claimed = await claimDueDeviceSessionRealtimeCloses(outboxTestDb.db, 10);
    const row = claimed.find(r => r.device_session_id === deviceSessionId);
    if (!row) throw new Error('row was not claimed');

    await outboxTestDb.db
      .update(device_session_realtime_closes)
      .set({ claimed_at: sql`now() - interval '10 minutes'` })
      .where(eq(device_session_realtime_closes.id, row.id));

    const reclaimed = await reclaimStaleDeviceSessionRealtimeCloses(outboxTestDb.db);
    expect(reclaimed.some(r => r.id === row.id)).toBe(true);
  });

  it('purges terminal rows past retention and keeps recent and active rows', async () => {
    const daysAgo = (days: number) =>
      new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const [oldDelivered, recentDelivered, oldFailed, active] = await outboxTestDb.db
      .insert(device_session_realtime_closes)
      .values([
        {
          kilo_user_id: kiloUserId,
          device_session_id: crypto.randomUUID(),
          receiver: 'session-ingest',
          status: 'delivered',
          created_at: daysAgo(35),
          delivered_at: daysAgo(31),
        },
        {
          kilo_user_id: kiloUserId,
          device_session_id: crypto.randomUUID(),
          receiver: 'session-ingest',
          status: 'delivered',
          delivered_at: daysAgo(1),
        },
        {
          kilo_user_id: kiloUserId,
          device_session_id: crypto.randomUUID(),
          receiver: 'event-service',
          status: 'failed',
          created_at: daysAgo(31),
        },
        {
          kilo_user_id: kiloUserId,
          device_session_id: crypto.randomUUID(),
          receiver: 'event-service',
          status: 'pending',
          created_at: daysAgo(31),
        },
      ])
      .returning({ id: device_session_realtime_closes.id });
    if (!oldDelivered || !recentDelivered || !oldFailed || !active) {
      throw new Error('seed insert failed');
    }

    const purged = await purgeTerminalDeviceSessionRealtimeCloses(outboxTestDb.db);
    expect(purged.deliveredPurged).toBeGreaterThanOrEqual(1);
    expect(purged.failedPurged).toBeGreaterThanOrEqual(1);

    const remaining = await outboxTestDb.db
      .select({ id: device_session_realtime_closes.id })
      .from(device_session_realtime_closes)
      .where(eq(device_session_realtime_closes.kilo_user_id, kiloUserId));
    expect(remaining.map(row => row.id).sort()).toEqual([recentDelivered.id, active.id].sort());
  });

  it('bounds last_error to the fixed reason enum', () => {
    expect(boundRealtimeCloseReason('http_status')).toBe('http_status');
    expect(boundRealtimeCloseReason('upstream body with secrets')).toBe('network');
    expect(boundRealtimeCloseReason(null)).toBe('network');
    expect(boundRealtimeCloseReason(undefined)).toBe('network');
  });
});
