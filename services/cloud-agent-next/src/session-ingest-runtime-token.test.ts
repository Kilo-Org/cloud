import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type HeldRuntimeToken,
  recordSessionIngestRuntimeParent,
  SessionIngestRuntimeDeniedError,
  sessionIngestRuntimeToken,
} from './session-ingest-runtime-token.js';

const PARENT = {
  parentId: '0f1e2d3c-4b5a-4968-8776-655443322110',
  rootSessionId: 'ses_0123456789abcdefghijklmnop',
  orgId: null,
};

function memoryStorage() {
  const map = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    put: async (key: string, value: unknown) => void map.set(key, value),
  };
}

const RPC_RECEIVER_MISSING = 'The RPC receiver does not implement the method "mintTokens"';

/**
 * A strict Workers service binding. Its method runs only when the receiver is the binding itself,
 * and the method handle cannot be re-bound: workerd answers the receiver error for a bound copy
 * even though `Function.prototype.bind` keeps the stub as `this`. `mints` counts accepted calls.
 */
function strictSts() {
  const binding = {
    mints: 0,
    async mintTokens(this: unknown, request: MintRequest): Promise<MintResult> {
      if (this !== binding) throw new TypeError(RPC_RECEIVER_MISSING);
      binding.mints += 1;
      return {
        status: 'ok',
        tokens: request.tokens.map(entry => ({
          status: 'issued' as const,
          audience: entry.audience,
          scope: entry.scope,
          token: `sts-${entry.scope}`,
          jti: crypto.randomUUID(),
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      };
    },
  };
  Object.defineProperty(binding.mintTokens, 'bind', {
    value: () => async () => {
      throw new TypeError(RPC_RECEIVER_MISSING);
    },
  });
  return binding;
}

function mintEnv() {
  const sts = strictSts();
  return {
    env: {
      ENVIRONMENT: 'development',
      STS: sts,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    },
    sts,
  };
}

function answer(status: number, token = 'runtime-1', expiresIn = 300) {
  return status === 200
    ? Response.json({
        access_token: token,
        token_type: 'Bearer',
        expires_in: expiresIn,
        scope: 'session-ingest:runtime.write',
      })
    : Response.json({ error: 'invalid_grant' }, { status });
}

afterEach(() => vi.unstubAllGlobals());

describe('sessionIngestRuntimeToken', () => {
  it('keeps the existing token path when no parent is recorded', async () => {
    const { env } = mintEnv();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    const held = { current: null as HeldRuntimeToken };
    expect(await sessionIngestRuntimeToken({ env, storage, held })).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('mints from the parent, reuses the token, and renews it a minute before it expires', async () => {
    const { env, sts } = mintEnv();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(answer(200, 'runtime-1'))
      .mockResolvedValueOnce(answer(200, 'runtime-2'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    let now = 1_000_000;
    const read = () => sessionIngestRuntimeToken({ env, storage, held, now: () => now });

    expect(await read()).toBe('runtime-1');
    expect(sts.mints).toBe(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('http://localhost:8800/internal/session-ingest/runtime-tokens');
    expect(JSON.parse(init.body)).toEqual({
      parent_id: PARENT.parentId,
      root_session_id: PARENT.rootSessionId,
      org_id: null,
    });
    expect(init.headers.Authorization).toBe('Bearer sts-uts:session-ingest.runtime-mint');

    now += 239_000;
    expect(await read()).toBe('runtime-1');
    now += 1_000;
    expect(await read()).toBe('runtime-2');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('throws the terminal denial when UTS refuses the parent or the caller declines', async () => {
    const { env } = mintEnv();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(400)));
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    await expect(sessionIngestRuntimeToken({ env, storage, held })).rejects.toBeInstanceOf(
      SessionIngestRuntimeDeniedError
    );
    await expect(
      sessionIngestRuntimeToken({ env, storage, held, beforeMint: async () => false })
    ).rejects.toBeInstanceOf(SessionIngestRuntimeDeniedError);
  });

  it('rejects a non-byte UTS answer chunk', async () => {
    const { env } = mintEnv();
    const body = new ReadableStream<unknown>({
      start(controller) {
        controller.enqueue('not bytes');
        controller.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200, ok: true, body }));
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    await expect(sessionIngestRuntimeToken({ env, storage, held })).rejects.toThrow(
      'Expected a byte stream'
    );
  });

  it('throws on a UTS outage so the caller retries instead of using another token', async () => {
    const { env } = mintEnv();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(503)));
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    await expect(sessionIngestRuntimeToken({ env, storage, held })).rejects.toThrow('503');
  });
});
