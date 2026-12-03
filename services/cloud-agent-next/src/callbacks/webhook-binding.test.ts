import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliverCallbackJob } from './delivery.js';
import type { ExecutionCallbackPayload } from './types.js';

const target = {
  url: 'https://hooks.kilosessions.ai/api/callbacks/execution',
  headers: {
    'X-Callback-Token': 'legacy-fixture',
    'x-webhook-namespace': 'namespace',
    'x-webhook-trigger-id': 'trigger-1',
    'x-webhook-request-id': 'request-1',
    'x-webhook-callback-capability': 'capability-fixture',
  },
};
const payload: ExecutionCallbackPayload = {
  sessionId: 'session-1',
  cloudAgentSessionId: 'session-1',
  status: 'completed',
};

function transport() {
  const fetch = vi.fn(async (_request: Request) => new Response(null, { status: 204 }));
  const external = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', external);
  return { fetch, external };
}

afterEach(() => vi.unstubAllGlobals());

describe('webhook execution callback transport', () => {
  it.each([undefined, '', 'legacy'])('keeps the HTTP callback unchanged under %j', async mode => {
    const { fetch, external } = transport();
    await expect(
      deliverCallbackJob(target, payload, 1, {
        env: {
          CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: mode,
          WEBHOOK_AGENT_INGEST: { fetch },
        },
      })
    ).resolves.toEqual({ type: 'success' });
    expect(fetch).not.toHaveBeenCalled();
    expect(external).toHaveBeenCalledWith(target.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...target.headers },
      body: JSON.stringify(payload),
      signal: expect.any(AbortSignal),
      redirect: 'manual',
    });
  });

  it.each([target.url, 'http://localhost:8793/api/callbacks/execution'])(
    'sends the capability without the legacy token through the binding for %s',
    async url => {
      const { fetch, external } = transport();
      await expect(
        deliverCallbackJob({ ...target, url }, payload, 1, {
          env: {
            CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'binding',
            WEBHOOK_AGENT_INGEST: { fetch },
          },
        })
      ).resolves.toEqual({ type: 'success' });
      expect(external).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledOnce();
      const request = fetch.mock.calls[0]![0];
      expect(request.url).toBe(url);
      expect(request.redirect).toBe('manual');
      expect(request.headers.get('x-callback-token')).toBeNull();
      expect(request.headers.get('x-webhook-callback-capability')).toBe('capability-fixture');
      expect(request.headers.get('x-webhook-request-id')).toBe('request-1');
      await expect(request.json()).resolves.toEqual(payload);
    }
  );

  it.each(['binding', 'unknown'])(
    'never falls back to HTTP without a configured %s transport',
    async mode => {
      const { external } = transport();
      await expect(
        deliverCallbackJob(target, payload, 1, {
          env: { CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: mode },
        })
      ).resolves.toEqual({ type: 'retry', delaySeconds: 60 });
      expect(external).not.toHaveBeenCalled();
    }
  );
});
