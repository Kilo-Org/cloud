import {
  env,
  evictAllDurableObjects,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionEventQueries } from '../../src/control-plane/session/event-queries.js';
import {
  EVENT_PRUNE_BATCH_DELAY_MS,
  EVENT_PRUNE_NEXT_AT_KEY,
  EVENT_PRUNE_RETRY_MS,
  EVENT_PRUNABLE_COUNT_KEY,
  EVENT_RETENTION_KEEP,
} from '../../src/control-plane/session/event-pruning.js';
import { readNativeEventPayload } from '../../src/control-plane/session/native-events.js';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { runTransactionalWipe } from '../../src/control-plane/session/transactional-wipe.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import {
  setUtsSocketHeaders,
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
} from '../../src/uts-socket-revocation.js';
import { seedRegistration } from './helpers/seed-registration.js';
import { waitFor } from './wait-for.js';

// The production window is 100k rows; the same code paths are exercised here
// with a ten-row window so every boundary is reachable in one test file.
vi.mock(import('../../src/control-plane/session/event-pruning.js'), async importOriginal => ({
  ...(await importOriginal()),
  EVENT_RETENTION_KEEP: 10,
  EVENT_RETENTION_BATCH: 5,
}));

const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;

const newSessionStub = () => sessions.getByName(`workspace_${crypto.randomUUID()}`);

const base = {
  executionId: '',
  sessionId: 'retention-session',
  streamEventType: 'kilocode',
  timestamp: 1,
};

function insertDisposable(
  queries: ReturnType<typeof createSessionEventQueries>,
  count: number
): void {
  for (let index = 0; index < count; index += 1)
    queries.insert({ ...base, payload: JSON.stringify({ event: 'output', data: `row ${index}` }) });
}

async function registeredSession() {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const sandboxId = `ses-${crypto.randomUUID().replaceAll('-', '')}`;
  const stub = sessions.getByName(sessionId);
  await stub.registerSessionFromMetadata({
    metadata: parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId, userId: 'retention-user', createdOnPlatform: 'cloud-agent-web' },
      auth: { kiloSessionId, kilocodeToken: 'test-token' },
      agent: { mode: 'code', model: 'test/model' },
      workspace: { sandboxId },
      lifecycle: { version: 1, timestamp: 1 },
    }),
    sandboxSelection: { provider: 'cloudflare' },
  });
  await seedRegistration(stub, {
    sandboxId,
    spec: {
      sessionId,
      kiloSessionId,
      directory: `/workspace/${sessionId}`,
      attemptId: `${sessionId}-requested`,
    },
    credentials: {
      userId: 'retention-user',
      kiloSessionId,
      kiloToken: 'test-token',
      scopeId: sessionId,
    },
  });
  return { stub, kiloSessionId };
}

type StreamFrame = {
  streamEventType?: string;
  data?: { type?: string; properties?: { id?: unknown } };
};

function emitted(frames: readonly StreamFrame[], type: string, id: unknown): boolean {
  return frames.some(
    frame =>
      frame.streamEventType === 'kilocode' &&
      frame.data?.type === type &&
      frame.data.properties?.id === id
  );
}

function eventCount(state: DurableObjectState): number {
  return [...state.storage.sql.exec<{ total: number }>('SELECT count(*) AS total FROM events')][0]
    .total;
}

function pruneNextAt(state: DurableObjectState): number | null | undefined {
  return state.storage.kv.get<number | null>(EVENT_PRUNE_NEXT_AT_KEY);
}

function readAlarm(stub: DurableObjectStub<SandboxSessionV2>): Promise<number | null> {
  return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}

afterEach(async () => {
  await reset();
});

describe('event retention', () => {
  it('deletes more than 100 rows in one statement and keeps authoritative rows', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      const textPart = {
        id: 'part_text',
        sessionID: 'ses_keep',
        messageID: 'msg_keep',
        type: 'text',
        text: 'v1 answer',
      };
      queries.upsert({
        ...base,
        entityId: 'message/msg_keep',
        payload: JSON.stringify({
          event: 'message.updated',
          properties: {
            info: {
              id: 'msg_keep',
              sessionID: 'ses_keep',
              role: 'assistant',
              time: { created: 1 },
            },
          },
        }),
      });
      queries.upsert({
        ...base,
        entityId: 'part/msg_keep/part_text',
        payload: JSON.stringify({
          type: 'message.part.updated',
          event: 'message.part.updated',
          properties: { part: textPart },
        }),
      });
      queries.upsert({
        ...base,
        entityId: 'terminal-message/msg_keep',
        payload: JSON.stringify({ text: 'final' }),
      });
      queries.upsert({
        ...base,
        entityId: 'cloud-status',
        payload: JSON.stringify({ event: 'cloud.status', properties: {} }),
      });
      // Materialized preparation rows are authoritative too; the allowlist
      // protects every prefix it does not name.
      queries.upsert({
        ...base,
        entityId: 'preparation/attempt/attempt_1',
        payload: JSON.stringify({ event: 'preparing', properties: {} }),
      });
      queries.upsert({
        ...base,
        entityId: 'preparation/attempt/attempt_1/step/setup',
        payload: JSON.stringify({ event: 'preparing', properties: {} }),
      });
      insertDisposable(queries, 150);

      // 140 victims in one statement: an id list would exceed Cloudflare
      // SQLite's 100 bound-parameter cap and fail here.
      expect(queries.pruneBeyondRetention(10, 150)).toEqual({ deleted: 140, hasMore: false });

      expect(
        readNativeEventPayload(queries.findByEntityId('part/msg_keep/part_text')?.payload ?? '')
          ?.properties.part
      ).toMatchObject({ text: 'v1 answer' });
      expect(queries.findByEntityId('message/msg_keep')).not.toBeNull();
      expect(queries.findByEntityId('terminal-message/msg_keep')).not.toBeNull();
      expect(queries.findByEntityId('cloud-status')).not.toBeNull();
      expect(queries.findByEntityId('preparation/attempt/attempt_1')).not.toBeNull();
      expect(queries.findByEntityId('preparation/attempt/attempt_1/step/setup')).not.toBeNull();
      expect(eventCount(state)).toBe(6 + 10);
    });
  });

  it('deletes nothing at the window boundary and exactly one row past it', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      insertDisposable(queries, EVENT_RETENTION_KEEP);
      expect(queries.hasPrunableOverflow()).toBe(false);
      expect(queries.pruneBeyondRetention()).toEqual({ deleted: 0, hasMore: false });

      insertDisposable(queries, 1);
      expect(queries.hasPrunableOverflow()).toBe(true);
      expect(queries.pruneBeyondRetention()).toEqual({ deleted: 1, hasMore: false });
      expect(eventCount(state)).toBe(EVENT_RETENTION_KEEP);
    });
  });

  it('keeps the newest row when the window is one', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      insertDisposable(queries, 3);
      const newest = queries.getLatestEventId();
      expect(queries.pruneBeyondRetention(1, 10)).toEqual({ deleted: 2, hasMore: false });
      expect(queries.findByFilters({}).map(event => event.id)).toEqual([newest]);
    });
  });

  it('arms no alarm for a small or idle session', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, (_instance, state) => {
      insertDisposable(createSessionEventQueries(drizzle(state.storage), state.storage), 9);
    });
    await evictAllDurableObjects();
    await runInDurableObject(stub, instance => instance.getSession());
    expect(await readAlarm(stub)).toBeNull();
    expect(
      await runInDurableObject(stub, (_instance, state) => pruneNextAt(state))
    ).toBeUndefined();

    await evictAllDurableObjects();
    await runInDurableObject(stub, instance => instance.getSession());
    expect(await readAlarm(stub)).toBeNull();
  });

  it('drains an oversized session that wakes without new messages', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, (_instance, state) => {
      insertDisposable(createSessionEventQueries(drizzle(state.storage), state.storage), 21);
      // Simulate a session that grew before retention existed.
      state.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, null);
    });
    await evictAllDurableObjects();

    await runInDurableObject(stub, instance => instance.getSession());
    expect(await readAlarm(stub)).not.toBeNull();
    const firstDeadline = await runInDurableObject(stub, (_instance, state) => pruneNextAt(state));
    expect(typeof firstDeadline).toBe('number');
    expect(firstDeadline).toBeGreaterThan(Date.now() - 1);

    // Three passes: 5, 5, then 1; the last batch is short, so the deadline clears.
    let passes = 0;
    for (;;) {
      const deadline = await runInDurableObject(stub, (_instance, state) => pruneNextAt(state));
      if (typeof deadline !== 'number') break;
      await runInDurableObject(stub, async (instance, state) => {
        state.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, Date.now() - 1);
        await instance.alarm();
      });
      passes += 1;
      expect(passes).toBeLessThan(10);
    }

    expect(passes).toBe(3);
    expect(await runInDurableObject(stub, (_instance, state) => eventCount(state))).toBe(
      EVENT_RETENTION_KEEP
    );
    expect(await readAlarm(stub)).toBeNull();
  });

  it('keeps the alarm armed on a retry delay when a sweep fails', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, (_instance, state) => {
      insertDisposable(createSessionEventQueries(drizzle(state.storage), state.storage), 21);
      state.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, null);
    });
    await evictAllDurableObjects();
    await runInDurableObject(stub, instance => instance.getSession());

    await runInDurableObject(stub, async (instance, state) => {
      vi.spyOn(instance.eventQueries, 'pruneBeyondRetention').mockImplementation(() => {
        throw new Error('storage unavailable');
      });
      const now = Date.now();
      state.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, now - 1);
      await instance.alarm();
      const retryAt = pruneNextAt(state);
      expect(typeof retryAt).toBe('number');
      expect(retryAt).toBeGreaterThanOrEqual(now + EVENT_PRUNE_RETRY_MS - 1_000);
      expect(await state.storage.getAlarm()).toBe(retryAt);
    });
  });

  it('continues shortly while a batch was full', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, (_instance, state) => {
      insertDisposable(createSessionEventQueries(drizzle(state.storage), state.storage), 21);
      state.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, null);
    });
    await evictAllDurableObjects();
    await runInDurableObject(stub, instance => instance.getSession());

    await runInDurableObject(stub, async (instance, state) => {
      const now = Date.now();
      state.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, now - 1);
      await instance.alarm();
      const nextAt = pruneNextAt(state);
      expect(typeof nextAt).toBe('number');
      expect(nextAt).toBeGreaterThanOrEqual(now + EVENT_PRUNE_BATCH_DELAY_MS - 1_000);
      expect(await state.storage.getAlarm()).toBe(nextAt);
    });
  });

  it('orders the window by mutation cursor when ids diverge', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      queries.upsert({ ...base, entityId: 'worktree-changes/1', payload: '{}' });
      queries.upsert({ ...base, entityId: 'worktree-changes/2', payload: '{}' });
      queries.upsert({ ...base, entityId: 'worktree-changes/3', payload: '{}' });
      // The oldest row keeps its id and takes the newest cursor.
      queries.upsert({ ...base, entityId: 'worktree-changes/1', payload: '{"revision":2}' });

      expect(queries.pruneBeyondRetention(2, 10)).toEqual({ deleted: 1, hasMore: false });
      expect(queries.findByEntityId('worktree-changes/1')).not.toBeNull();
      expect(queries.findByEntityId('worktree-changes/2')).toBeNull();
      expect(queries.findByEntityId('worktree-changes/3')).not.toBeNull();
    });
  });

  it('counts prunable rows once and never rescans on the write path', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, (instance, state) => {
      const queries = instance.eventQueries;
      // Protected transcript rows far above the window never count as prunable.
      for (let index = 0; index < 20; index += 1)
        queries.upsert({
          ...base,
          entityId: `message/msg_${index}`,
          payload: JSON.stringify({
            event: 'message.updated',
            properties: {
              info: {
                id: `msg_${index}`,
                sessionID: 'ses_keep',
                role: 'assistant',
                time: { created: 1 },
              },
            },
          }),
        });
      insertDisposable(queries, 5);
      expect(queries.countPrunable()).toBe(5);

      // The counter is the only source on the write path: a row removed behind
      // its back is not re-counted by the next prunable write.
      state.storage.sql.exec(
        'DELETE FROM events WHERE id = (SELECT max(id) FROM events WHERE entity_id IS NULL)'
      );
      insertDisposable(queries, 1);
      expect(queries.countPrunable()).toBe(6);
      expect(state.storage.kv.get(EVENT_PRUNE_NEXT_AT_KEY)).toBeUndefined();
    });
    expect(await readAlarm(stub)).toBeNull();
  });

  it('re-arms a persisted prune deadline that has no alarm', async () => {
    const stub = newSessionStub();
    const deadline = Date.now() + 60_000;
    await runInDurableObject(stub, (_instance, state) => {
      insertDisposable(createSessionEventQueries(drizzle(state.storage), state.storage), 11);
      state.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, deadline);
    });
    // A failed arm left the deadline stored with nothing scheduled.
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
    await evictAllDurableObjects();

    // A read-only wake heals the missing alarm.
    await runInDurableObject(stub, instance => instance.getSession());
    expect(await readAlarm(stub)).toBe(deadline);
  });

  it('replaces a stale alarm stuck at the persisted prune deadline', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, async (instance, state) => {
      const now = Date.now();
      const stale = now - 10 * 60_000;
      state.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, stale);
      await state.storage.setAlarm(stale);
      const setAlarm = vi.spyOn(state.storage, 'setAlarm');

      await instance['scheduleOversizedLogPrune'](now);

      expect(setAlarm).toHaveBeenCalledWith(stale);
    });
  });

  it('preserves a pending sweep deadline across new prunable writes', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, async (instance, state) => {
      const queries = instance.eventQueries;
      insertDisposable(queries, EVENT_RETENTION_KEEP + 1);
      await waitFor(async () => expect(await state.storage.getAlarm()).not.toBeNull());
      const continuation = state.storage.kv.get<number | null>(EVENT_PRUNE_NEXT_AT_KEY);
      expect(typeof continuation).toBe('number');
      const alarm = await state.storage.getAlarm();
      expect(alarm).toBe(continuation);

      // A full-batch continuation is never overwritten or re-armed.
      insertDisposable(queries, 1);
      expect(state.storage.kv.get<number | null>(EVENT_PRUNE_NEXT_AT_KEY)).toBe(continuation);
      expect(await state.storage.getAlarm()).toBe(alarm);

      // A failed sweep's retry deadline is equally sticky.
      const retry = Date.now() + EVENT_PRUNE_RETRY_MS;
      state.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, retry);
      insertDisposable(queries, 1);
      expect(state.storage.kv.get<number | null>(EVENT_PRUNE_NEXT_AT_KEY)).toBe(retry);
      expect(await state.storage.getAlarm()).toBe(alarm);
    });
  });

  it('does not count a re-upsert of an existing prunable row', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, async (instance, state) => {
      const queries = instance.eventQueries;
      for (let index = 0; index < EVENT_RETENTION_KEEP; index += 1)
        queries.upsert({ ...base, entityId: `worktree-changes/${index}`, payload: '{}' });
      expect(queries.countPrunable()).toBe(EVENT_RETENTION_KEEP);

      // Same row, new cursor: zero rows added, so zero counted.
      queries.upsert({ ...base, entityId: 'worktree-changes/0', payload: '{"revision":2}' });
      expect(queries.countPrunable()).toBe(EVENT_RETENTION_KEEP);
      expect(state.storage.kv.get(EVENT_PRUNE_NEXT_AT_KEY)).toBeUndefined();
    });
    expect(await readAlarm(stub)).toBeNull();
  });

  it('rolls the prunable count back with a failed insert transaction', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      insertDisposable(queries, 3);
      expect(queries.countPrunable()).toBe(3);

      expect(() =>
        state.storage.transactionSync(() => {
          queries.insert({ ...base, payload: '{}' });
          throw new Error('rollback');
        })
      ).toThrow('rollback');

      // Both the row and its KV count rolled back in the same SQLite transaction.
      expect(queries.countPrunable()).toBe(3);
      expect(queries.findByFilters({})).toHaveLength(3);
    });
  });

  it('rolls retention state back with a failed wipe and clears it on commit', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      insertDisposable(queries, 3);
      expect(queries.countPrunable()).toBe(3);
      const deadline = Date.now() + 30_000;
      state.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, deadline);
      const wipe = (deleteApplicationTables: () => void) =>
        runTransactionalWipe({
          storage: state.storage,
          locatorKey: 'control_plane_wipe_locator',
          generationKey: 'control_plane_generation',
          generation: 2,
          locator: null,
          deleteApplicationTables,
        });

      expect(() =>
        wipe(() => {
          state.storage.kv.delete(EVENT_PRUNABLE_COUNT_KEY);
          state.storage.kv.delete(EVENT_PRUNE_NEXT_AT_KEY);
          throw new Error('wipe failed');
        })
      ).toThrow('wipe failed');
      expect(state.storage.kv.get(EVENT_PRUNABLE_COUNT_KEY)).toEqual({
        count: 3,
        latestEventId: 3,
      });
      expect(state.storage.kv.get(EVENT_PRUNE_NEXT_AT_KEY)).toBe(deadline);

      wipe(() => state.storage.sql.exec('DELETE FROM events'));
      expect(state.storage.kv.get(EVENT_PRUNABLE_COUNT_KEY)).toBeUndefined();
      expect(state.storage.kv.get(EVENT_PRUNE_NEXT_AT_KEY)).toBeUndefined();

      // A later notification row recounts from empty and arms nothing.
      queries.upsert({ ...base, entityId: 'workspace-artifacts/1', payload: '{}' });
      expect(queries.countPrunable()).toBe(1);
      expect(state.storage.kv.get(EVENT_PRUNE_NEXT_AT_KEY)).toBeUndefined();
    });
    expect(await readAlarm(stub)).toBeNull();
  });

  it('clears retention state when the generation wipe resets storage', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      insertDisposable(queries, 3);
      expect(queries.countPrunable()).toBe(3);
      state.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, Date.now() + 30_000);
      state.storage.kv.put('control_plane_generation', 1);
    });
    await evictAllDurableObjects();
    await runInDurableObject(stub, instance => instance.getSession());
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.kv.get(EVENT_PRUNABLE_COUNT_KEY)
      )
    ).toBeUndefined();
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.kv.get(EVENT_PRUNE_NEXT_AT_KEY)
      )
    ).toBeUndefined();
  });

  it('recounts and arms when a rolled-forward worker left the count stale', async () => {
    const stub = newSessionStub();
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      insertDisposable(queries, EVENT_RETENTION_KEEP);
      // Simulate an older Worker's cache: in sync at id keep, then it inserts
      // rows directly into SQLite without ever updating the cache.
      state.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, null);
      state.storage.kv.put(EVENT_PRUNABLE_COUNT_KEY, {
        count: EVENT_RETENTION_KEEP,
        latestEventId: EVENT_RETENTION_KEEP,
      });
      for (let index = 1; index <= 5; index += 1)
        state.storage.sql.exec(
          `INSERT INTO events
             (execution_id, session_id, stream_event_type, payload, timestamp, mutation_cursor)
           VALUES ('', 'retention-session', 'output', '{}', 1, ?)`,
          EVENT_RETENTION_KEEP + index
        );
    });
    await evictAllDurableObjects();

    // A read-only wake detects the drift, recounts once, and arms the sweep.
    await runInDurableObject(stub, instance => instance.getSession());
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.kv.get(EVENT_PRUNABLE_COUNT_KEY)
      )
    ).toEqual({
      count: EVENT_RETENTION_KEEP + 5,
      latestEventId: EVENT_RETENTION_KEEP + 5,
    });
    expect(await readAlarm(stub)).not.toBeNull();
  });

  it('refreshes an idle UTS stream, then closes it when its feed check is stale', async () => {
    const { stub } = await registeredSession();
    const fixture = await createUtsFixture();
    const headers = new Headers({ Upgrade: 'websocket' });
    const now = Date.now();
    setUtsSocketHeaders(headers, {
      sub: 'retention-user',
      sid: crypto.randomUUID(),
      issuedAt: Math.floor(now / 1000),
    });
    await runInDurableObject(stub, (instance, state) => {
      Object.assign(instance.env, { ENVIRONMENT: fixture.environment, UTS_FEED: fixture.feed });
      return state.storage.deleteAlarm();
    });
    const response = await stub.fetch(
      new Request('https://session.test/stream?replay=false', { headers })
    );
    const socket = response.webSocket;
    if (!socket) throw new Error('Missing session stream');
    let closeCode: number | undefined;
    socket.addEventListener('close', event => {
      closeCode = event.code;
    });
    socket.accept();
    const checkedAt = now + UTS_SOCKET_RECHECK_INTERVAL_MS + 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(checkedAt);
    try {
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      await runInDurableObject(stub, (_instance, state) => {
        expect(state.getWebSockets('stream')[0]?.deserializeAttachment()).toMatchObject({
          utsRevocationCheckedAt: checkedAt,
        });
      });
      expect(await readAlarm(stub)).toBe(checkedAt + UTS_SOCKET_RECHECK_INTERVAL_MS);
      clock.mockReturnValue(checkedAt + 21 * 60_000);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      await waitFor(() => expect(closeCode).toBe(1013));
    } finally {
      clock.mockRestore();
    }
  });

  it('closes an idle ticketed non-UTS stream when its viewer window ends', async () => {
    const { stub } = await registeredSession();
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const response = await stub.fetch(
        new Request(
          'https://session.test/stream?replay=false&ticket=redeemed&viewerExpiresAt=9999999999999',
          { headers: { Upgrade: 'websocket' } }
        )
      );
      expect(response.status).toBe(101);
      const socket = response.webSocket;
      if (!socket) throw new Error('Missing session stream');
      let closeCode: number | undefined;
      socket.addEventListener('close', event => {
        closeCode = event.code;
      });
      socket.accept();
      const expectedExpiry = now + UTS_SOCKET_MAX_UNCHECKED_MS;
      await runInDurableObject(stub, (_instance, state) => {
        expect(state.getWebSockets('stream')[0]?.deserializeAttachment()).toMatchObject({
          viewerExpiresAt: expectedExpiry,
        });
      });
      expect(await readAlarm(stub)).toBe(expectedExpiry);
      clock.mockReturnValue(expectedExpiry);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      await waitFor(() => expect(closeCode).toBe(1013));
    } finally {
      clock.mockRestore();
    }
  });

  it('re-emits pending interactions after a disposable-row prune', async () => {
    const { stub, kiloSessionId } = await registeredSession();
    await stub.onEvents({
      events: [
        { type: 'question.asked', properties: { id: 'q_keep', sessionID: kiloSessionId } },
        { type: 'permission.asked', properties: { id: 'p_keep', sessionID: kiloSessionId } },
      ],
    });
    const pruned = await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      insertDisposable(queries, 21);
      return queries.pruneBeyondRetention(10, 150);
    });
    expect(pruned.deleted).toBeGreaterThan(0);

    // A fresh connect replays pending interactions from the session's own
    // interaction state, which retention never touches.
    const response = await stub.fetch(
      new Request('https://session.test/stream?replay=false', {
        headers: { Upgrade: 'websocket' },
      })
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (!socket) throw new Error('Missing session stream');
    socket.accept();
    const frames: StreamFrame[] = [];
    const settled = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('stream did not re-emit pending interactions')),
        3_000
      );
      socket.addEventListener('message', event => {
        frames.push(JSON.parse(String(event.data)) as StreamFrame);
        if (
          emitted(frames, 'question.asked', 'q_keep') &&
          emitted(frames, 'permission.asked', 'p_keep')
        ) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    try {
      await settled;
    } finally {
      socket.close();
    }

    expect(frames.filter(frame => frame.streamEventType === 'connected')).toHaveLength(1);
    expect(emitted(frames, 'question.asked', 'q_keep')).toBe(true);
    expect(emitted(frames, 'permission.asked', 'p_keep')).toBe(true);
  });
});
