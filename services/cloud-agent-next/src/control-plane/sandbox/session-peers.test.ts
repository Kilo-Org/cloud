import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControlPlaneWorkspaceStoppedPayload } from '../../shared/control-plane-protocol.js';
import { createSessionPeers } from './session-peers.js';

const diagnosticsLogger = vi.hoisted(() => {
  const logger = {
    withFields: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  logger.withFields.mockReturnValue(logger);
  return logger;
});

vi.mock('../../logger.js', () => ({ logger: diagnosticsLogger }));

const NOW = 1_700_000_000_000;
const BASE_RETRY_MS = 2_000;
const TTL_MS = 60 * 60 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const STOP_KEY = `control_plane_pending_workspace_stop/${SESSION_ID}`;

function stopPayload(
  overrides: Partial<ControlPlaneWorkspaceStoppedPayload> = {}
): ControlPlaneWorkspaceStoppedPayload {
  return {
    requestedAt: NOW,
    stopEpoch: 1,
    attemptId: 'attempt-1',
    ...overrides,
  };
}

function fakeKv() {
  const store = new Map<string, unknown>();
  return {
    store,
    kv: {
      get: <T>(key: string) => store.get(key) as T | undefined,
      put: (key: string, value: unknown) => {
        store.set(key, structuredClone(value));
      },
      delete: (key: string) => store.delete(key),
      list: <T>({ prefix = '' }: { prefix?: string } = {}) =>
        new Map(
          [...store]
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => [key, structuredClone(value) as T])
        ),
    },
  };
}

function setup(options: { retryMs?: number; db?: unknown } = {}) {
  const { kv, store } = fakeKv();
  const peer = { onWorkspaceStopped: vi.fn(async () => {}), onEvents: vi.fn(async () => {}) };
  const waitUntil: Promise<unknown>[] = [];
  const sessions = createSessionPeers(
    {
      storage: {
        get: async (key: string) => (key === 'control_plane_owner' ? 'user-1' : store.get(key)),
        kv,
      },
      waitUntil: (work: Promise<unknown>) => {
        waitUntil.push(work);
      },
    } as never,
    (options.db ?? {}) as never,
    'sbx-000000000000000000000000000000000000000000000000',
    {
      timers: () => ({ sessionNotifyDeadlineMs: options.retryMs ?? BASE_RETRY_MS }) as never,
      allocation: async () => {
        throw new Error('unused');
      },
      peerFor: () => peer as never,
    }
  );
  return { sessions, store, peer, waitUntil };
}

async function flushAsync() {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(async () => {
  await flushAsync();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.mocked(diagnosticsLogger.withFields).mockClear();
  vi.mocked(diagnosticsLogger.warn).mockClear();
});

describe('pending workspace stop records', () => {
  it('initializes attempts, retry deadline, and expiry when remembering a stop', () => {
    const { sessions, store } = setup();

    sessions.rememberStop(SESSION_ID, stopPayload());

    expect(store.get(STOP_KEY)).toEqual({
      payload: stopPayload(),
      dueAt: NOW + BASE_RETRY_MS,
      attempts: 0,
      expiresAt: NOW + TTL_MS,
    });
    expect(sessions.nextStopAt()).toBe(NOW + BASE_RETRY_MS);
  });

  it('applies exponential backoff capped at five minutes', () => {
    const { sessions, store } = setup();
    sessions.rememberStop(SESSION_ID, stopPayload());

    let now = NOW + BASE_RETRY_MS;
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      vi.setSystemTime(now);
      sessions.redispatchStops();
      const record = store.get(STOP_KEY) as {
        dueAt: number;
        attempts: number;
        expiresAt: number;
      };
      expect(record.attempts).toBe(attempt);
      expect(record.expiresAt).toBe(NOW + TTL_MS);
      const delay = record.dueAt - now;
      expect(delay).toBe(Math.min(MAX_BACKOFF_MS, BASE_RETRY_MS * 2 ** attempt));
      expect(delay).toBeGreaterThanOrEqual(BASE_RETRY_MS);
      now = record.dueAt;
    }
  });

  it('never shortens the retry interval below sessionNotifyDeadlineMs', () => {
    const retryMs = 10 * 60 * 1000;
    const { sessions, store } = setup({ retryMs });
    sessions.rememberStop(SESSION_ID, stopPayload());

    const now = NOW + retryMs;
    vi.setSystemTime(now);
    sessions.redispatchStops();

    const record = store.get(STOP_KEY) as { dueAt: number; attempts: number };
    expect(record.attempts).toBe(1);
    expect(record.dueAt - now).toBe(retryMs);
  });

  it('prunes a record after twelve retry attempts', () => {
    const { sessions, store, peer } = setup();
    sessions.rememberStop(SESSION_ID, stopPayload());

    let now = NOW;
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      const current = store.get(STOP_KEY) as { dueAt: number };
      now = current.dueAt;
      vi.setSystemTime(now);
      sessions.redispatchStops();
    }

    expect(store.has(STOP_KEY)).toBe(false);
    expect(sessions.nextStopAt()).toBeNull();
    expect(peer.onWorkspaceStopped).not.toHaveBeenCalled();
    expect(diagnosticsLogger.withFields).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        event: 'pending_workspace_stop_dropped',
        reason: 'max_attempts',
      })
    );
  });

  it('keeps legacy records parseable and derives their expiry from requestedAt', () => {
    const { sessions, store } = setup();
    const payload = stopPayload();
    store.set(STOP_KEY, { payload, dueAt: NOW + BASE_RETRY_MS });

    expect(sessions.nextStopAt()).toBe(NOW + BASE_RETRY_MS);

    const retryAt = NOW + BASE_RETRY_MS;
    vi.setSystemTime(retryAt);
    sessions.redispatchStops();

    expect(store.get(STOP_KEY)).toEqual({
      payload,
      dueAt: retryAt + BASE_RETRY_MS * 2,
      attempts: 1,
      expiresAt: payload.requestedAt + TTL_MS,
    });
  });

  it('prunes expired legacy records so no alarm remains scheduled', () => {
    const { sessions, store } = setup();
    const payload = stopPayload();
    store.set(STOP_KEY, { payload, dueAt: NOW + BASE_RETRY_MS });

    vi.setSystemTime(payload.requestedAt + TTL_MS);

    expect(sessions.nextStopAt()).toBeNull();
    expect(store.has(STOP_KEY)).toBe(false);
    expect(diagnosticsLogger.withFields).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        event: 'pending_workspace_stop_dropped',
        reason: 'expired',
      })
    );
  });

  it('traverses each forwarded event payload only once while bounding and enqueueing', () => {
    const routeDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            get: () => ({ sessionId: SESSION_ID }),
          }),
        }),
      }),
    };
    const { sessions } = setup({ db: routeDb });
    let reads = 0;
    const event = {
      type: 'message.part.updated',
      properties: {
        sessionID: 'ses_1',
        get part() {
          reads++;
          return { type: 'text', id: 'part_1', text: 'hello' };
        },
      },
    };
    sessions.forwardEvents(
      { type: 'session.events', sessionId: SESSION_ID, events: [event] } as never,
      true
    );
    expect(reads).toBe(1);
  });

  it('acknowledges a legacy record only for the matching stop epoch and attempt', async () => {
    const { sessions, store } = setup();
    const payload = stopPayload();
    store.set(STOP_KEY, { payload, dueAt: NOW + BASE_RETRY_MS });

    sessions.notify(SESSION_ID, {
      kind: 'workspace_stopped',
      payload: stopPayload({ attemptId: 'attempt-other' }),
    });
    await flushAsync();
    expect(store.has(STOP_KEY)).toBe(true);

    sessions.notify(SESSION_ID, { kind: 'workspace_stopped', payload });
    await flushAsync();
    expect(store.has(STOP_KEY)).toBe(false);
  });
});
