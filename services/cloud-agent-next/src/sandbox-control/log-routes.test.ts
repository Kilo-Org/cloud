import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import type { HonoContext } from '../hono-context.js';
import { CONTROL_LOG_ARCHIVE_NAME } from '../shared/control-diagnostics.js';
import { registerControlLogRoutes } from './log-routes.js';
import { mintSandboxTransferGrant } from './sandbox-transfer-grant.js';

const secret = 'log-route-test-secret';
const identity = {
  sandboxId: 'sandbox_test',
  allocationId: 'allocation_test',
  wrapperInstanceId: '00000000-0000-4000-8000-000000000001',
};
const batchId = '00000000-0000-4000-8000-000000000002';
const authorization = `Bearer ${mintSandboxTransferGrant(identity, ['logs'], secret).grant}`;
const logBase = [
  '/sandbox-transfer',
  identity.sandboxId,
  identity.allocationId,
  identity.wrapperInstanceId,
  'logs',
].join('/');

const routes = [
  {
    kind: 'archive',
    url: `${logBase}/${CONTROL_LOG_ARCHIVE_NAME}`,
    contentType: 'application/gzip',
    body: new Uint8Array([0x1f, 0x8b, 0x08, 0x00]),
  },
  {
    kind: 'batch',
    url: `${logBase}/${batchId}`,
    contentType: 'application/json',
    body: JSON.stringify({
      version: 1,
      sequence: 0,
      droppedRecords: 0,
      records: [{ timestamp: 100, event: 'wrapper.lifecycle', fields: { phase: 'starting' } }],
    }),
  },
] as const;

const routeCases = routes.map(route => [route.kind, route] as const);

function setup() {
  const put = vi.fn().mockResolvedValue({});
  const app = new Hono<HonoContext>();
  registerControlLogRoutes(app);
  const env = {
    NEXTAUTH_SECRET: secret,
    R2_BUCKET: { put },
  } as unknown as Env;
  return {
    put,
    send: (route: (typeof routes)[number], init: RequestInit = {}) =>
      Promise.resolve(
        app.request(
          route.url,
          {
            method: 'PUT',
            ...init,
            headers: {
              Authorization: authorization,
              'Content-Type': route.contentType,
              ...((init.headers as Record<string, string> | null | undefined) ?? {}),
            },
          },
          env
        )
      ),
  };
}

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

describe('sandbox log body reads', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(routeCases)('stores a complete %s upload', async (_kind, route) => {
    const { put, send } = setup();
    const response = await send(route, { body: route.body });
    expect(response.status).toBe(204);
    expect(put).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(routeCases)(
    'returns 408 for a stalled %s body without storing it',
    async (_kind, route) => {
      const { put, send } = setup();
      const { stream, started, cancel } = stallingStream();
      const pending = send(route, { body: stream, duplex: 'half' } as RequestInit);
      await started;
      await vi.advanceTimersByTimeAsync(30_001);
      const response = await settleWithinTurn(pending);
      expect(response.status).toBe(408);
      expect(put).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it.each(routeCases)('returns 400 when the %s request aborts mid-read', async (_kind, route) => {
    const { put, send } = setup();
    const controller = new AbortController();
    const { stream, started, cancel } = stallingStream();
    const pending = send(route, {
      body: stream,
      duplex: 'half',
      signal: controller.signal,
    } as RequestInit);
    await started;
    controller.abort();
    const response = await settleWithinTurn(pending);
    expect(response.status).toBe(400);
    expect(put).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it.each(routeCases)(
    'returns 400 for a pre-aborted %s request without storing it',
    async (_kind, route) => {
      const { put, send } = setup();
      const controller = new AbortController();
      controller.abort();
      const response = await settleWithinTurn(
        send(route, { body: route.body, signal: controller.signal })
      );
      expect(response.status).toBe(400);
      expect(put).not.toHaveBeenCalled();
    }
  );

  it.each(routeCases)(
    'returns 400 when the %s body stream fails after a partial chunk',
    async (_kind, route) => {
      const { put, send } = setup();
      const stream = erroringStream(new Error('stream reset'));
      const response = await settleWithinTurn(
        send(route, { body: stream, duplex: 'half' } as RequestInit)
      );
      expect(response.status).toBe(400);
      expect(put).not.toHaveBeenCalled();
      expect(stream.locked).toBe(false);
    }
  );

  it.each(routeCases)(
    'returns 413 for an oversized %s stream without storing it',
    async (_kind, route) => {
      const { put, send } = setup();
      const cancel = vi.fn();
      const chunk = new Uint8Array(64 * 1024);
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            controller.enqueue(chunk);
          },
          cancel,
        },
        { highWaterMark: 0 }
      );
      const response = await settleWithinTurn(
        send(route, { body: stream, duplex: 'half' } as RequestInit)
      );
      expect(response.status).toBe(413);
      expect(put).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBe(false);
    }
  );
});
