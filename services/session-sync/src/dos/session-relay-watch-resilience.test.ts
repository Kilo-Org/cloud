import { runInDurableObject } from 'cloudflare:test';
import { liveEnvelopeSchema, type LiveEnvelope } from '@kilocode/session-ingest-contracts';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { relayState, relayWatches } from '../db/relay-sqlite-schema';
import type { Env } from '../env';
import { mintTicket } from '../live/ticket';
import type { Principal, Tenant } from '../protocol';
import { grant, personal, testEnv } from '../../test/helpers';
import { getRelayStub, type SessionRelayDO } from './SessionRelayDO';

const USER_1 = '00000000-0000-4000-8000-000000000001';
const USER_2 = '00000000-0000-4000-8000-000000000002';
const USER_3 = '00000000-0000-4000-8000-000000000003';
const USER_4 = '00000000-0000-4000-8000-000000000004';
const USER_5 = '00000000-0000-4000-8000-000000000005';
const USERS = [USER_1, USER_2, USER_3, USER_4, USER_5] as const;
const WATCH_TIMEOUT_MS = 5_000;

const originalSetTimeout = globalThis.setTimeout.bind(globalThis);
const originalClearTimeout = globalThis.clearTimeout.bind(globalThis);

function syntheticSession(index: number): string {
  return `ses_00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let settled = false;
  let cancel: (() => void) | undefined;
  const watched = promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  try {
    await Promise.race([
      watched,
      new Promise<void>(resolve => {
        const timer = originalSetTimeout(resolve, ms);
        cancel = () => {
          originalClearTimeout(timer);
        };
      }),
    ]);
  } finally {
    cancel?.();
  }
  return settled;
}

async function flushMicrotasks(turns = 24): Promise<void> {
  for (let index = 0; index < turns; index++) await Promise.resolve();
}

type RelayInternals = {
  env: Env;
  watchRefreshAt: number | null;
  watchSerial: Promise<void>;
  watchQueueDepth: number;
  notifyWatch(ticket: Pick<Principal, 'userID' | 'tenant'> & { sessionID: string }): Promise<void>;
};

type WatchInput = { tenant: Tenant; sessionID: string; watching: boolean };
type WatchHandler = (userID: string, input: WatchInput) => Promise<void> | void;

function presenceBinding(handler: WatchHandler): Env['SESSION_PRESENCE_DO'] {
  return {
    idFromName: (name: string) => ({ name }) as unknown as DurableObjectId,
    get: (id: DurableObjectId) => ({
      watch: (input: WatchInput) => {
        const raw = (id as unknown as { name?: string }).name;
        const userID = raw ? (JSON.parse(raw) as [string, string])[1] : 'unknown';
        try {
          return Promise.resolve(handler(userID, input));
        } catch (error) {
          return Promise.reject(error);
        }
      },
    }),
  } as unknown as Env['SESSION_PRESENCE_DO'];
}

type FrameSource = { next(type: string): Promise<LiveEnvelope> };
type Deferred = {
  promise: Promise<void>;
  resolve: (value: void | PromiseLike<void>) => void;
  reject: (reason?: unknown) => void;
};

const openSockets: WebSocket[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const ws of openSockets) {
    try {
      if (ws.readyState < WebSocket.CLOSING) ws.close(1000, 'Test completed');
    } catch {
      // A socket that already closed needs no cleanup.
    }
  }
  openSockets.length = 0;
  vi.restoreAllMocks();
});

async function openViewer(
  stub: DurableObjectStub<SessionRelayDO>,
  principal: Principal,
  sessionID: string
): Promise<FrameSource> {
  const request = new Request('https://session-sync.test/ticket', {
    headers: { authorization: `Bearer ${await grant(principal)}` },
  });
  const token = (
    await mintTicket(request, testEnv, principal, 'session-relay', 'viewer', sessionID)
  ).ticket;
  const response = await stub.fetch(
    new Request('https://relay.test/', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
    })
  );
  expect(response.status).toBe(101);
  const ws = response.webSocket;
  if (!ws) throw new Error('Relay did not upgrade');
  const messages: LiveEnvelope[] = [];
  const waiters: Array<{ type: string; resolve: (message: LiveEnvelope) => void }> = [];
  ws.addEventListener('message', event => {
    const message = liveEnvelopeSchema.parse(JSON.parse(String(event.data)));
    const index = waiters.findIndex(waiter => waiter.type === message.type);
    if (index >= 0) waiters.splice(index, 1)[0]?.resolve(message);
    else messages.push(message);
  });
  ws.accept();
  openSockets.push(ws);
  return {
    next(type) {
      const index = messages.findIndex(message => message.type === type);
      const message = index < 0 ? undefined : messages.splice(index, 1)[0];
      if (message) return Promise.resolve(message);
      const { promise, resolve } = Promise.withResolvers<LiveEnvelope>();
      waiters.push({ type, resolve });
      return promise;
    },
  };
}

type FaultKind = 'ok' | 'rate_limited' | 'bad_gateway' | 'timeout' | 'crash';

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function seededFaultOrder(seed: number): FaultKind[] {
  const faults: FaultKind[] = ['ok', 'rate_limited', 'bad_gateway', 'timeout', 'crash'];
  const random = mulberry32(seed);
  for (let index = faults.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    const current = faults[index]!;
    faults[index] = faults[swap]!;
    faults[swap] = current;
  }
  return faults;
}

function faultFailure(fault: FaultKind | undefined): Error | undefined {
  switch (fault) {
    case 'rate_limited':
      return new Error('Synthetic 429 rate limited');
    case 'bad_gateway':
      return new Error('Synthetic 502 bad gateway');
    case 'crash':
      return new Error('Synthetic presence transport crash');
    case 'timeout':
      return new Error('Relay presence watch RPC timed out');
    default:
      return undefined;
  }
}

describe('SessionRelayDO presence watch resilience', () => {
  it('bounds a stalled watch, reports watch_unavailable, and resumes on the next call', async () => {
    const principal = personal(USER_1);
    const sessionID = syntheticSession(1);
    const stub = getRelayStub(testEnv, principal.tenant, sessionID);
    const viewer = await openViewer(stub, principal, sessionID);
    await viewer.next('hello');
    await runInDurableObject(stub, async instance => {
      const relay = instance as unknown as RelayInternals;
      await relay.watchSerial;
    });

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const points: Array<{ blobs: string[] }> = [];
    const calls: Array<{ userID: string; watching: boolean }> = [];
    const stalled = Promise.withResolvers<void>();
    let mode: 'stall' | 'ok' = 'stall';
    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as RelayInternals;
      const original = relay.env;
      relay.env = {
        ...original,
        SESSION_SYNC_METRICS: {
          writeDataPoint: (point: { blobs: string[] }) => {
            points.push(point);
          },
        } as unknown as Env['SESSION_SYNC_METRICS'],
        SESSION_PRESENCE_DO: presenceBinding((userID, input) => {
          calls.push({ userID, watching: input.watching });
          if (mode === 'stall') return stalled.promise;
        }),
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let settled = false;
        const task = relay.notifyWatch({ ...principal, sessionID }).then(() => {
          settled = true;
        });
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.watching).toBe(true);
        await vi.advanceTimersByTimeAsync(WATCH_TIMEOUT_MS - 1);
        await flushMicrotasks();
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await settlesWithin(task, 500)).toBe(true);
        expect(settled).toBe(true);
        await task;
        expect(relay.watchQueueDepth).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(drizzle(state.storage).select().from(relayWatches).all()).toHaveLength(1);
        mode = 'ok';
        await relay.notifyWatch({ ...principal, sessionID });
        expect(calls).toHaveLength(2);
        expect(calls[1]?.watching).toBe(true);
        expect(relay.watchQueueDepth).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(drizzle(state.storage).select().from(relayWatches).all()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        stalled.resolve();
        relay.env = original;
      }
    });
    await expect(viewer.next('error')).resolves.toMatchObject({
      body: { code: 'watch_unavailable' },
    });
    expect(errors).toHaveBeenCalledWith('Relay presence watch failed');
    expect(
      points.some(
        point =>
          point.blobs[1] === 'relayWatch' &&
          point.blobs[2] === 'watch_queue' &&
          point.blobs[3] === 'error'
      )
    ).toBe(true);
  });

  it('coalesces a per-user burst without blocking another user', async () => {
    const principal = personal(USER_1);
    const other = personal(USER_2);
    const sessionID = syntheticSession(2);
    const stub = getRelayStub(testEnv, principal.tenant, sessionID);
    const viewer = await openViewer(stub, principal, sessionID);
    await viewer.next('hello');
    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as RelayInternals;
      await relay.watchSerial;
      const original = relay.env;
      const calls: Array<{ userID: string; watching: boolean }> = [];
      const firstRelease = Promise.withResolvers<void>();
      let userACalls = 0;
      relay.env = {
        ...original,
        SESSION_PRESENCE_DO: presenceBinding((userID, input) => {
          calls.push({ userID, watching: input.watching });
          if (userID === principal.userID) {
            userACalls++;
            if (userACalls === 1) return firstRelease.promise;
          }
        }),
      };
      try {
        const active = relay.notifyWatch({ ...principal, sessionID });
        const sameTick = relay.notifyWatch({ ...principal, sessionID });
        expect(relay.watchQueueDepth).toBe(1);
        await flushMicrotasks();
        expect(userACalls).toBe(1);
        const burst = Array.from({ length: 48 }, () =>
          relay.notifyWatch({ ...principal, sessionID })
        );
        expect(relay.watchQueueDepth).toBeLessThanOrEqual(2);
        let otherSettled = false;
        const otherTask = relay.notifyWatch({ ...other, sessionID }).then(() => {
          otherSettled = true;
        });
        await flushMicrotasks();
        expect(calls.filter(call => call.userID === other.userID)).toHaveLength(1);
        expect(await settlesWithin(otherTask, 1_000)).toBe(true);
        expect(otherSettled).toBe(true);
        const server = state.getWebSockets()[0];
        if (!server) throw new Error('Missing relay socket');
        await instance.webSocketClose(server, 1000, 'Viewer left', true);
        firstRelease.resolve();
        const drained = Promise.all([active, sameTick, ...burst]).then(() => undefined);
        expect(await settlesWithin(drained, 1_000)).toBe(true);
        await flushMicrotasks();
        expect(relay.watchQueueDepth).toBe(0);
        expect(userACalls).toBe(2);
        expect(
          calls.filter(call => call.userID === principal.userID).map(call => call.watching)
        ).toEqual([true, false]);
        expect(drizzle(state.storage).select().from(relayWatches).all()).toEqual([]);
      } finally {
        firstRelease.resolve();
        relay.env = original;
      }
    });
  });

  it('cancels queued watch work and bounds an in-flight watch during purge', async () => {
    const principal = personal(USER_1);
    const sessionID = syntheticSession(3);
    const stub = getRelayStub(testEnv, principal.tenant, sessionID);
    const viewer = await openViewer(stub, principal, sessionID);
    await viewer.next('hello');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as RelayInternals;
      await relay.watchSerial;
      const original = relay.env;
      const calls: boolean[] = [];
      const stalled = Promise.withResolvers<void>();
      relay.env = {
        ...original,
        SESSION_PRESENCE_DO: presenceBinding((_userID, input) => {
          calls.push(input.watching);
          if (input.watching) return stalled.promise;
        }),
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const active = relay.notifyWatch({ ...principal, sessionID });
        await flushMicrotasks();
        expect(calls).toEqual([true]);
        let pendingSettled = false;
        const pending = relay.notifyWatch({ ...principal, sessionID }).then(() => {
          pendingSettled = true;
        });
        expect(relay.watchQueueDepth).toBe(2);
        let purgeSettled = false;
        let purgeFailure: unknown;
        const purging = instance.purge().then(
          () => {
            purgeSettled = true;
          },
          error => {
            purgeFailure = error;
            purgeSettled = true;
          }
        );
        await flushMicrotasks();
        expect(pendingSettled).toBe(true);
        await pending;
        expect(relay.watchQueueDepth).toBe(1);
        expect(calls).toEqual([true]);
        await vi.advanceTimersByTimeAsync(WATCH_TIMEOUT_MS);
        expect(await settlesWithin(purging, 1_000)).toBe(true);
        expect(purgeSettled).toBe(true);
        expect(purgeFailure).toBeUndefined();
        await active;
        expect(calls).toEqual([true, false]);
        expect(relay.watchQueueDepth).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        const db = drizzle(state.storage);
        expect(db.select().from(relayWatches).all()).toEqual([]);
        expect(db.select().from(relayState).get()?.purged).toBe(true);
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        vi.useRealTimers();
        stalled.resolve();
        relay.env = original;
      }
    });
    expect(errors).toHaveBeenCalledWith('Relay presence watch failed');
  });

  it('cleans purge watches concurrently, keeps failed rows, and recovers on alarm wake', async () => {
    const sessionID = syntheticSession(4);
    const stub = getRelayStub(testEnv, personal(USER_1).tenant, sessionID);
    const faults = seededFaultOrder(0x5eed0004);
    expect(new Set(faults)).toEqual(
      new Set(['ok', 'rate_limited', 'bad_gateway', 'timeout', 'crash'])
    );
    const plan: Map<string, FaultKind> = new Map(
      USERS.map((userID, index) => [userID, faults[index]!] as const)
    );
    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as RelayInternals;
      const db = drizzle(state.storage);
      db.insert(relayWatches)
        .values(
          USERS.map(userID => ({
            user_id: userID,
            tenant: { type: 'user' as const, id: userID },
            session_id: sessionID,
          }))
        )
        .run();
      relay.watchRefreshAt = Date.now() + 60_000;
      const original = relay.env;
      const calls: Array<{ userID: string; watching: boolean }> = [];
      const stalled = new Map<string, Deferred>();
      let recovered = false;
      relay.env = {
        ...original,
        SESSION_PRESENCE_DO: presenceBinding((userID, input) => {
          calls.push({ userID, watching: input.watching });
          if (recovered) return;
          const fault = plan.get(userID);
          if (fault === 'timeout') {
            const wait = Promise.withResolvers<void>();
            stalled.set(userID, wait);
            return wait.promise;
          }
          const failure = faultFailure(fault);
          if (failure) throw failure;
        }),
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const expectedRows = db.select().from(relayWatches).all();
        const expectedFirstFailure = expectedRows
          .map(row => faultFailure(plan.get(row.user_id)))
          .find(error => error !== undefined)?.message;
        expect(expectedFirstFailure).toBeDefined();
        let purgeSettled = false;
        let purgeError: unknown;
        const purging = instance.purge().then(
          () => {
            purgeSettled = true;
          },
          error => {
            purgeError = error;
            purgeSettled = true;
          }
        );
        await flushMicrotasks();
        expect(calls).toHaveLength(USERS.length);
        expect(calls.every(call => !call.watching)).toBe(true);
        const remaining = db
          .select()
          .from(relayWatches)
          .all()
          .map(row => row.user_id)
          .sort();
        expect(remaining).toEqual(USERS.filter(userID => plan.get(userID) !== 'ok').sort());
        expect(purgeSettled).toBe(false);
        await vi.advanceTimersByTimeAsync(WATCH_TIMEOUT_MS);
        expect(await settlesWithin(purging, 1_000)).toBe(true);
        expect(purgeSettled).toBe(true);
        expect(purgeError).toBeInstanceOf(Error);
        expect((purgeError as Error).message).toBe(expectedFirstFailure);
        expect(db.select().from(relayWatches).all()).toHaveLength(USERS.length - 1);
        expect(db.select().from(relayState).get()?.purged).toBe(true);
        expect(await state.storage.getAlarm()).not.toBeNull();
        expect(vi.getTimerCount()).toBe(0);
        for (const wait of stalled.values()) {
          wait.reject(new Error('Synthetic late presence failure'));
        }
        await flushMicrotasks();
        vi.useRealTimers();
        recovered = true;
        await instance.alarm();
        await relay.watchSerial;
        expect(db.select().from(relayWatches).all()).toEqual([]);
        expect(db.select().from(relayState).get()?.purged).toBe(true);
        expect(await state.storage.get('watchRefreshAt')).toBeUndefined();
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        vi.useRealTimers();
        for (const wait of stalled.values()) wait.resolve();
        relay.env = original;
      }
    });
  });
});
