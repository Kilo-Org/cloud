import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  ServiceFetchTimeoutError,
} from './bounded-service-fetch';
import {
  sessionSyncGetState,
  sessionSyncRegister,
  type SessionSyncUser,
} from './session-sync-client';

jest.mock('@/lib/web-config.server', () => ({
  SESSION_SYNC_WORKER_URL: 'https://sync.test',
}));

const USER = { id: 'user-1', api_token_pepper: 'pepper-1' } as SessionSyncUser;
const SESSION_ID = 'ses_synthetic';
const SOURCE_ID = '00000000-0000-4000-8000-000000000011';
const SECRET = 'test-only-nextauth-secret';

const liveState = {
  version: 1 as const,
  sessionID: SESSION_ID,
  tenant: { type: 'user' as const, id: USER.id },
  deleted: false as const,
  creatorID: USER.id,
  sourceID: SOURCE_ID,
  position: 0,
  revision: 0,
  batches: 0,
  lastReceipt: null,
  usage: { entities: 0, inlineBytes: 0, blobBytes: 0 },
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function exchangeBody() {
  return {
    version: 1,
    token: 'grant-token-1',
    expiresAt: '2026-01-01T00:01:00.000Z',
    tenant: { type: 'user', id: USER.id },
    userID: USER.id,
  };
}

function stalledJsonResponse() {
  const encoder = new TextEncoder();
  const cancel = jest.fn(async () => undefined);
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(encoder.encode('{"version":1'));
      }
    },
    cancel,
  });
  return { response: new Response(stream, { status: 200 }), cancel };
}

function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  void promise.then(
    value => {
      state.settled = true;
      state.value = value;
    },
    error => {
      state.settled = true;
      state.error = error;
    }
  );
  return state;
}

describe('session-sync-client upstream budget', () => {
  // WebCrypto signing settles through a real event-loop turn, so the transcript
  // flush below must yield to the real loop without moving the fake clock.
  const realSetTimeout = setTimeout;
  const fetchMock = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>();
  let previousSecretRead: typeof globalThis.__kilocodeServerSecretRead;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    previousSecretRead = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(async () => SECRET);
    fetchMock.mockReset();
    jest.spyOn(global, 'fetch').mockImplementation(fetchMock);
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = previousSecretRead;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function installDelayedSecret(delayMs: number) {
    installServerSecretRead(async () => {
      await new Promise<void>(resolve => {
        setTimeout(resolve, delayMs);
      });
      return SECRET;
    });
  }

  async function drainMicrotasks() {
    for (let turn = 0; turn < 25; turn += 1) await Promise.resolve();
    await jest.advanceTimersByTimeAsync(0);
  }

  async function flushRealMicrotasks() {
    for (let index = 0; index < 10; index += 1) {
      for (let microtask = 0; microtask < 10; microtask += 1) await Promise.resolve();
      await new Promise<void>(resolve => realSetTimeout(resolve, 0));
      await jest.advanceTimersByTimeAsync(0);
    }
  }

  test('shares one deadline between a transcript credential read and the fetch', async () => {
    installDelayedSecret(5_000);
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined));

    const outcome = track(sessionSyncGetState(USER, SESSION_ID, null));

    await jest.advanceTimersByTimeAsync(4_999);
    expect(outcome.settled).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    await flushRealMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(outcome.settled).toBe(false);

    await jest.advanceTimersByTimeAsync(2_500);
    expect(outcome.settled).toBe(false);

    await jest.advanceTimersByTimeAsync(500);
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(TRPCError);
    expect(outcome.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect((outcome.error as TRPCError).cause).toBeInstanceOf(ServiceFetchTimeoutError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('shares one deadline between the mutation credential read and the exchange fetch', async () => {
    installDelayedSecret(5_000);
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined));

    const outcome = track(
      sessionSyncRegister(USER, SESSION_ID, null, { version: 1, sourceID: SOURCE_ID })
    );

    await jest.advanceTimersByTimeAsync(4_999);
    expect(outcome.settled).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    await drainMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(2_500);
    expect(outcome.settled).toBe(false);

    await jest.advanceTimersByTimeAsync(500);
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(TRPCError);
    expect(outcome.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('shares one deadline between the credential exchange and the session mutation', async () => {
    fetchMock.mockImplementation(input => {
      const url = String(input);
      if (url === 'https://sync.test/v1/auth/exchange') {
        return new Promise<Response>(resolve => {
          setTimeout(() => resolve(jsonResponse(exchangeBody())), 6_000);
        });
      }
      return new Promise<Response>(() => undefined);
    });

    const outcome = track(
      sessionSyncRegister(USER, SESSION_ID, null, { version: 1, sourceID: SOURCE_ID })
    );

    await drainMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(5_900);
    expect(outcome.settled).toBe(false);

    await jest.advanceTimersByTimeAsync(100);
    await drainMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(outcome.settled).toBe(false);

    await jest.advanceTimersByTimeAsync(1_500);
    expect(outcome.settled).toBe(false);

    await jest.advanceTimersByTimeAsync(500);
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(TRPCError);
    expect(outcome.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('bounds a stalled credential read to the shared deadline before fetching', async () => {
    installServerSecretRead(() => new Promise<string>(() => undefined));

    const outcome = track(
      sessionSyncRegister(USER, SESSION_ID, null, { version: 1, sourceID: SOURCE_ID })
    );

    await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS - 1_000);
    expect(outcome.settled).toBe(false);

    await jest.advanceTimersByTimeAsync(1_000);
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(TRPCError);
    expect(outcome.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('passes the remaining budget to the response body read', async () => {
    installDelayedSecret(5_000);
    const { response, cancel } = stalledJsonResponse();
    fetchMock.mockResolvedValueOnce(response);

    const outcome = track(
      sessionSyncRegister(USER, SESSION_ID, null, { version: 1, sourceID: SOURCE_ID })
    );

    await jest.advanceTimersByTimeAsync(5_000);
    await drainMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(2_500);
    expect(outcome.settled).toBe(false);

    await jest.advanceTimersByTimeAsync(500);
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(TRPCError);
    expect(outcome.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(cancel).toHaveBeenCalled();
  });

  test('returns a parsed read result with an immediate credential', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(liveState));
    await expect(sessionSyncGetState(USER, SESSION_ID, null)).resolves.toEqual(liveState);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('rejects an unpaired-surrogate session ID as BAD_REQUEST before fetching', async () => {
    const outcome = track(sessionSyncGetState(USER, 'ses_bad\uD800id', null));

    await drainMicrotasks();
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(TRPCError);
    expect(outcome.error).toMatchObject({ code: 'BAD_REQUEST' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
