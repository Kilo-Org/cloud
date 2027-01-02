import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { inbound } from '../../src/routes/inbound';
import type { CaptureRequestResult } from '../../src/dos/TriggerDO';
import { encodeUserIdForPath } from '@kilocode/worker-utils/user-id-encoding';
import type { HonoContext } from '../../src/index';

/** Counts per key like the platform limiter, without its clock. */
function limiter(limit: number) {
  const used = new Map<string, number>();
  return {
    limit: async ({ key }: { key: string }) => {
      const count = (used.get(key) ?? 0) + 1;
      used.set(key, count);
      return { success: count <= limit };
    },
  };
}

function harness({
  sender = 100,
  trigger = 100,
  captureResult = { success: true, requestId: 'request-1' },
}: {
  sender?: number;
  trigger?: number;
  captureResult?: CaptureRequestResult;
} = {}) {
  const idFromName = vi.fn((name: string) => name);
  const captureRequest = vi.fn(async () => captureResult);
  const env = {
    INBOUND_SENDER_RATE_LIMITER: limiter(sender),
    INBOUND_TRIGGER_RATE_LIMITER: limiter(trigger),
    TRIGGER_DO: {
      idFromName,
      get: () => ({ captureRequest }),
    },
  } as unknown as Env;
  const app = new Hono<HonoContext>();
  app.route('/inbound', inbound);
  const post = (path: string, address = '192.0.2.1') =>
    app.fetch(
      new Request(`https://example.test/inbound/${path}`, {
        method: 'POST',
        headers: { 'CF-Connecting-IP': address },
        body: '{}',
      }),
      env
    );
  return { idFromName, captureRequest, post };
}

describe('inbound webhook admission', () => {
  it.each([
    ['uppercase trigger', 'user/user-1/Trigger'],
    ['encoded slash in the trigger', 'user/user-1/a%2Fb'],
    ['oversized trigger', `org/org-1/${'a'.repeat(65)}`],
    ['oversized owner', `org/${'a'.repeat(257)}/trigger-1`],
    ['control character in the owner', 'org/org%0A1/trigger-1'],
  ])('answers 404 without addressing a Durable Object: %s', async (_name, path) => {
    const { idFromName, post } = harness();
    expect((await post(path)).status).toBe(404);
    expect(idFromName).not.toHaveBeenCalled();
  });

  it('captures in a single Durable Object call', async () => {
    const { captureRequest, post } = harness();

    expect((await post('user/user-1/trigger-1')).status).toBe(200);
    expect(captureRequest).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Unauthorized', 401],
    ['Trigger not configured or inactive', 404],
    ['Too many in-flight requests', 429],
    ['Payload too large', 413],
    ['Failed to queue request for processing', 500],
    ['Invalid Idempotency-Key header', 400],
  ] as const)('maps %s from captureRequest to %i', async (error, status) => {
    const { post } = harness({ captureResult: { success: false, error } });

    const response = await post('user/user-1/trigger-1');
    expect(response.status).toBe(status);
    if (status === 401) {
      expect(response.headers.get('WWW-Authenticate')).toBe('Bearer');
    }
  });

  it('maps Body validation failed from captureRequest to 400 with issues', async () => {
    const { post } = harness({
      captureResult: {
        success: false,
        error: 'Body validation failed',
        issues: [{ path: '/name', message: 'Required' }],
      },
    });

    const response = await post('user/user-1/trigger-1');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      success: false,
      error: 'Body validation failed',
      issues: [{ path: '/name', message: 'Required' }],
    });
  });

  it('answers 200 with skipped for RUN_IN_PROGRESS', async () => {
    const { post } = harness({ captureResult: { success: false, error: 'RUN_IN_PROGRESS' } });

    const response = await post('user/user-1/trigger-1');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, data: { skipped: true } });
  });

  it('accepts UUID and encoded OAuth owners', async () => {
    const { idFromName, post } = harness();
    const oauth = 'oauth/google:123';
    expect((await post(`user/${encodeUserIdForPath(oauth)}/trigger-1`)).status).toBe(200);
    expect((await post('org/00000000-0000-4000-8000-000000000001/a')).status).toBe(200);
    expect(idFromName).toHaveBeenCalledWith(`user/${oauth}/trigger-1`);
  });

  it('limits one address on one trigger without blocking another sender', async () => {
    const { idFromName, post } = harness({ trigger: 2 });
    await post('user/user-1/trigger-1');
    await post('user/user-1/trigger-1');
    idFromName.mockClear();

    const limited = await post('user/user-1/trigger-1');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('60');
    expect(idFromName).not.toHaveBeenCalled();

    expect((await post('user/user-1/trigger-1', '192.0.2.2')).status).toBe(200);
    expect((await post('user/user-1/trigger-2')).status).toBe(200);
  });

  it('limits one address probing many triggers', async () => {
    const { idFromName, post } = harness({ sender: 2 });
    await post('user/user-1/trigger-1');
    await post('user/user-1/trigger-2');
    idFromName.mockClear();
    expect((await post('user/user-1/trigger-3')).status).toBe(429);
    expect(idFromName).not.toHaveBeenCalled();
  });

  it('checks sender and trigger limits concurrently', async () => {
    let markSenderCalled!: () => void;
    const senderCalled = new Promise<void>(resolve => {
      markSenderCalled = resolve;
    });
    let resolveSender!: (result: { success: boolean }) => void;
    const senderLimit = vi.fn(async () => {
      markSenderCalled();
      return await new Promise<{ success: boolean }>(resolve => {
        resolveSender = resolve;
      });
    });
    const triggerLimit = vi.fn(async () => ({ success: true }));
    const idFromName = vi.fn((name: string) => name);
    const captureRequest = vi.fn(async () => ({ success: true, requestId: 'request-1' }));
    const env = {
      INBOUND_SENDER_RATE_LIMITER: { limit: senderLimit },
      INBOUND_TRIGGER_RATE_LIMITER: { limit: triggerLimit },
      TRIGGER_DO: {
        idFromName,
        get: () => ({ captureRequest }),
      },
    } as unknown as Env;
    const app = new Hono<HonoContext>();
    app.route('/inbound', inbound);

    const responsePromise = app.fetch(
      new Request('https://example.test/inbound/user/user-1/trigger-1', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '192.0.2.1' },
        body: '{}',
      }),
      env
    );

    await senderCalled;
    expect(triggerLimit).toHaveBeenCalledTimes(1);
    expect(triggerLimit).toHaveBeenCalledWith({
      key: '192.0.2.1|user/user-1/trigger-1',
    });

    resolveSender({ success: true });
    expect((await responsePromise).status).toBe(200);
    expect(idFromName).toHaveBeenCalledTimes(1);
    expect(captureRequest).toHaveBeenCalledTimes(1);
  });
});
