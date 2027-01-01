import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SECURITY_CALLBACK_BINDING_PATH,
  SECURITY_CALLBACK_BINDING_TARGET,
} from '@kilocode/worker-utils/security-callback-binding';
import { CallbackTargetSchema } from '../persistence/schemas.js';
import { logger } from '../logger.js';
import { deliverCallbackJob } from './delivery.js';
import type { ExecutionCallbackPayload } from './types.js';

const PROOF = '0b7e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const payload: ExecutionCallbackPayload = {
  sessionId: 'session-1',
  cloudAgentSessionId: 'session-1',
  executionId: 'execution-1',
  status: 'completed',
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(['analysis', 'remediation'] as const)('%s callback transport', kind => {
  const target = {
    url: SECURITY_CALLBACK_BINDING_TARGET,
    securityCallback: { kind, resourceId: ID, attemptProof: PROOF },
  };
  const legacy = {
    url: `https://security-auto-analysis.kilosessions.ai/internal/security-${kind}-callback/${ID}?attempt=old-fixture`,
    headers: { 'X-Callback-Token': 'legacy-fixture' },
  };
  it.each([202, 302, 401, 409, 503, 'exception'] as const)(
    'handles binding outcome %s without leaking the proof or falling back',
    async outcome => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const log = vi.spyOn(logger, 'withFields');
      const bindingFetch = vi.fn(async (_request: Request) => {
        if (outcome === 'exception') throw new Error(`synthetic transport error ${PROOF}`);
        return new Response(null, { status: outcome });
      });
      const prepared = CallbackTargetSchema.parse(JSON.parse(JSON.stringify(target)));
      expect(prepared.url).not.toContain(PROOF);
      expect(prepared.headers).toBeUndefined();
      const result = await deliverCallbackJob(prepared, payload, 1, {
        env: {
          SECURITY_AUTO_ANALYSIS: { fetch: bindingFetch },
        },
      });
      expect(result.type).toBe(
        outcome === 202 || outcome === 409
          ? 'success'
          : outcome === 503 || outcome === 'exception'
            ? 'retry'
            : 'failed'
      );
      expect(bindingFetch).toHaveBeenCalledOnce();
      const request = bindingFetch.mock.calls[0]![0];
      expect(request.url).toBe(`https://security-auto-analysis${SECURITY_CALLBACK_BINDING_PATH}`);
      expect(request.redirect).toBe('manual');
      expect(request.headers.has('x-callback-token')).toBe(false);
      expect(request.headers.has('authorization')).toBe(false);
      expect(JSON.stringify([...request.headers])).not.toContain(PROOF);
      await expect(request.json()).resolves.toEqual({ target: target.securityCallback, payload });
      expect(fetch).not.toHaveBeenCalled();
      expect(JSON.stringify([log.mock.calls, result])).not.toContain(PROOF);
    }
  );

  it.each([202, 302, 401, 409, 503] as const)(
    'cancels an unread binding response body for status %s',
    async status => {
      const cancel = vi.fn(async () => undefined);
      const bindingFetch = vi.fn(
        async (_request: Request) => new Response(new ReadableStream({ cancel }), { status })
      );
      const prepared = CallbackTargetSchema.parse(JSON.parse(JSON.stringify(target)));

      await deliverCallbackJob(prepared, payload, 1, {
        env: {
          SECURITY_AUTO_ANALYSIS: { fetch: bindingFetch },
        },
      });

      expect(cancel).toHaveBeenCalledOnce();
    }
  );

  it('ignores a rejected binding response body cancellation', async () => {
    const cancel = vi.fn(() => Promise.reject(new Error('stream already locked')));
    const bindingFetch = vi.fn(
      async (_request: Request) => new Response(new ReadableStream({ cancel }), { status: 202 })
    );
    const prepared = CallbackTargetSchema.parse(JSON.parse(JSON.stringify(target)));

    await expect(
      deliverCallbackJob(prepared, payload, 1, {
        env: {
          SECURITY_AUTO_ANALYSIS: { fetch: bindingFetch },
        },
      })
    ).resolves.toEqual({ type: 'success' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('records an inactive attempt separately from an accepted delivery', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const log = vi.spyOn(logger, 'withFields');
    const prepared = CallbackTargetSchema.parse(JSON.parse(JSON.stringify(target)));
    const deliver = async (status: number) =>
      deliverCallbackJob(prepared, payload, 1, {
        env: {
          SECURITY_AUTO_ANALYSIS: {
            fetch: vi.fn(async (_request: Request) => new Response(null, { status })),
          },
        },
      });

    await expect(deliver(409)).resolves.toEqual({ type: 'success' });
    await expect(deliver(202)).resolves.toEqual({ type: 'success' });

    const fields = log.mock.calls.map(([logged]) => logged);
    expect(fields).toContainEqual(
      expect.objectContaining({ status: 409, outcome: 'inactive_attempt' })
    );
    expect(fields).toContainEqual(expect.objectContaining({ status: 202, outcome: 'accepted' }));
    expect(fields).not.toContainEqual(expect.objectContaining({ resultType: 'failed' }));
  });

  it('drains a stored legacy target over HTTP without minting or using the binding', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', fetch);
    const mintTokens = vi.fn();
    const bindingFetch = vi.fn();
    await expect(
      deliverCallbackJob(legacy, payload, 1, {
        env: {
          ENVIRONMENT: 'production',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
          STS: { mintTokens },
          SECURITY_AUTO_ANALYSIS: { fetch: bindingFetch },
        },
      })
    ).resolves.toEqual({ type: 'success' });
    expect(mintTokens).not.toHaveBeenCalled();
    expect(bindingFetch).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      legacy.url,
      expect.objectContaining({
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          ...legacy.headers,
        }),
        redirect: 'manual',
      })
    );
  });

  it.each([
    ['Error', new Error(`synthetic binding failure ${PROOF}`), 'Error'],
    ['non-Error', `synthetic non-error ${PROOF}`, 'unknown'],
  ] as const)(
    'logs structured error attribution for a binding %s without leaking the proof',
    async (_label, thrown, expectedErrorName) => {
      const errorLog = vi.fn();
      const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({
        error: errorLog,
        warn: vi.fn(),
        info: vi.fn(),
      } as unknown as ReturnType<typeof logger.withFields>);
      const prepared = CallbackTargetSchema.parse(JSON.parse(JSON.stringify(target)));
      const bindingFetch = vi.fn(async () => {
        throw thrown;
      });

      const result = await deliverCallbackJob(
        prepared,
        { ...payload, messageId: 'msg-security-binding' },
        1,
        { env: { SECURITY_AUTO_ANALYSIS: { fetch: bindingFetch } } }
      );

      expect(result).toEqual({ type: 'retry', delaySeconds: 60 });
      expect(withFields).toHaveBeenCalledWith({
        cloudAgentSessionId: payload.cloudAgentSessionId,
        kiloSessionId: payload.kiloSessionId,
        messageId: 'msg-security-binding',
        callbackKind: kind,
        errorName: expectedErrorName,
      });
      expect(errorLog).toHaveBeenCalledWith('Security callback binding failed');
      expect(JSON.stringify(withFields.mock.calls)).not.toContain(PROOF);
    }
  );

  it('does not send a typed target when the service binding is missing', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(deliverCallbackJob(target, payload, 1, { env: {} })).resolves.toEqual({
      type: 'retry',
      delaySeconds: 60,
    });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects a binding proof on an HTTP target', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const invalid = { ...target, url: legacy.url };
    expect(CallbackTargetSchema.safeParse(invalid).success).toBe(false);
    await expect(deliverCallbackJob(invalid, payload, 1, { env: {} })).resolves.toMatchObject({
      type: 'failed',
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

it.each([
  `https://other.test/internal/security-analysis-callback/${ID}`,
  'https://security-auto-analysis.kilosessions.ai/other-callback',
])('refuses an unlisted target without sending (%s)', async url => {
  const headers = { 'X-Callback-Token': 'legacy-fixture' };
  const fetch = vi.fn(async () => new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetch);
  const bindingFetch = vi.fn();
  for (const environment of [undefined, 'development']) {
    await expect(
      deliverCallbackJob({ url, headers }, payload, 1, {
        env: {
          ...(environment === undefined ? {} : { ENVIRONMENT: environment }),
          SECURITY_AUTO_ANALYSIS: { fetch: bindingFetch },
        },
      })
    ).resolves.toEqual({
      type: 'failed',
      error: 'callback credential unavailable: unlisted_callback_route',
    });
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(bindingFetch).not.toHaveBeenCalled();
});
