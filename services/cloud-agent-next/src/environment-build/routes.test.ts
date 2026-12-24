import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HonoContext } from '../hono-context.js';
import { registerEnvironmentBuildRoutes } from './routes.js';
import { mintRunnerCredential } from './runner-credential.js';

const secret = 'environment-build-route-test-secret';
const claims = {
  environmentId: '8f1f1c58-6c3f-4a1a-9e64-0d5f1f3c2b11',
  buildId: 'b0b4a9cf-7d8e-4a49-9d5e-6ef2b9b0f2aa',
  allocationId: '1f0c3f5e-6f43-4c38-8e2f-1d1d6f8f3c11',
  credential: 'a'.repeat(64),
};
const headers = { authorization: `Bearer ${mintRunnerCredential(claims, secret)}` };
const runnerBase = `http://worker.test/environment-build/${claims.environmentId}/${claims.buildId}`;
const endpoints = ['startup-failure', 'events', 'result'] as const;

function setup() {
  const runnerEvents = vi.fn().mockResolvedValue({ action: 'continue' });
  const runnerStartupFailure = vi.fn().mockResolvedValue('ok');
  const runnerResult = vi.fn().mockResolvedValue('ok');
  const app = new Hono<HonoContext>();
  registerEnvironmentBuildRoutes(app);
  const env = {
    NEXTAUTH_SECRET: secret,
    ENVIRONMENT_BUILD: { getByName: () => ({ runnerEvents, runnerStartupFailure, runnerResult }) },
  };
  return {
    runnerEvents,
    runnerStartupFailure,
    runnerResult,
    send: (init: RequestInit, endpoint = 'events') =>
      Promise.resolve(app.request(`${runnerBase}/${endpoint}`, init, env)),
  };
}

describe('runner control bodies', () => {
  it('stops reading a streamed body at the cap', async () => {
    const { runnerEvents, send } = setup();
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let sentBytes = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          // 8 MiB, thirty-two times the cap: a buffering reader would consume all of it.
          if (sentBytes >= 8 * 1024 * 1024) return controller.close();
          sentBytes += chunk.byteLength;
          controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 }
    );
    const response = await send({ method: 'POST', headers, body, duplex: 'half' } as RequestInit);
    expect(response.status).toBe(400);
    expect(sentBytes).toBeLessThanOrEqual(512 * 1024);
    expect(runnerEvents).not.toHaveBeenCalled();
  });

  it('delivers a body within the cap', async () => {
    const { runnerEvents, send } = setup();
    const response = await send({
      method: 'POST',
      headers,
      body: JSON.stringify({ sequence: 1, logs: ['ready'] }),
    });
    expect(response.status).toBe(200);
    expect(runnerEvents).toHaveBeenCalledWith(
      claims,
      expect.objectContaining({ sequence: 1, logs: ['ready'] })
    );
  });
});

describe('runner control body failures', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function settleWithinTurn<T>(promise: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const handle = setImmediate(() => reject(new Error('Request did not settle')));
      promise.then(
        value => {
          clearImmediate(handle);
          resolve(value);
        },
        error => {
          clearImmediate(handle);
          reject(error);
        }
      );
    });
  }

  function stallingStream() {
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          markStarted();
          return new Promise<void>(() => {});
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    return { stream, started, cancel };
  }

  function erroringStream(error: Error) {
    let pulls = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(new Uint8Array([1]));
          return;
        }
        controller.error(error);
      },
    });
  }

  function expectNoCoordinatorCalls(handlers: readonly unknown[]): void {
    for (const handler of handlers) expect(handler).not.toHaveBeenCalled();
  }

  it.each(endpoints)('returns 408 when the %s body stalls past the deadline', async endpoint => {
    const { send, runnerStartupFailure, runnerEvents, runnerResult } = setup();
    const { stream, started, cancel } = stallingStream();
    const pending = send(
      { method: 'POST', headers, body: stream, duplex: 'half' } as RequestInit,
      endpoint
    );
    await started;
    await vi.advanceTimersByTimeAsync(29_999);
    const early = await Promise.race([
      pending.then(() => 'settled' as const),
      Promise.resolve('pending' as const),
    ]);
    expect(early).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    const response = await settleWithinTurn(pending);
    expect(response.status).toBe(408);
    expect(await response.json()).toEqual({ error: 'request body timeout' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expectNoCoordinatorCalls([runnerStartupFailure, runnerEvents, runnerResult]);
  });

  it.each(endpoints)(
    'returns 400 when the %s body stream fails after a partial chunk',
    async endpoint => {
      const { send, runnerStartupFailure, runnerEvents, runnerResult } = setup();
      const stream = erroringStream(new Error('stream reset'));
      const response = await settleWithinTurn(
        send({ method: 'POST', headers, body: stream, duplex: 'half' } as RequestInit, endpoint)
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'request body unreadable' });
      expect(stream.locked).toBe(false);
      expectNoCoordinatorCalls([runnerStartupFailure, runnerEvents, runnerResult]);
    }
  );

  it.each(endpoints)('returns 400 when the %s request aborts mid-read', async endpoint => {
    const { send, runnerStartupFailure, runnerEvents, runnerResult } = setup();
    const controller = new AbortController();
    const { stream, started, cancel } = stallingStream();
    const pending = send(
      {
        method: 'POST',
        headers,
        body: stream,
        duplex: 'half',
        signal: controller.signal,
      } as RequestInit,
      endpoint
    );
    await started;
    controller.abort();
    const response = await settleWithinTurn(pending);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'request body unreadable' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    expectNoCoordinatorCalls([runnerStartupFailure, runnerEvents, runnerResult]);
  });
});
