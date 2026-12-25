import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resourceOriginOf,
  UTS_PROTECTED_RESOURCE_METADATA_PATH,
  type FeedReaderBinding,
} from '@kilocode/uts-contracts';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { createPatString, PAT_LOOKUP_TIMEOUT_MS } from '@kilocode/verify';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import type { Env } from '../types.js';
import { authenticateV1 } from './auth.js';
import { V1Failure } from './errors.js';

const ASKED = { incompleteSigners: true };

const fixture = await createUtsFixture('development');
const asked: { method: 'bootstrap' | 'jwks'; options: unknown }[] = [];

/** The feed Worker reports incomplete signers only when the caller asks for them. */
function withIncompleteSigners(
  answer: unknown,
  options: { incompleteSigners?: boolean } | undefined
): unknown {
  return options?.incompleteSigners === true
    ? { ...(answer as Record<string, unknown>), incompleteSigners: [1] }
    : answer;
}

const feed: FeedReaderBinding = {
  head: () => fixture.feed.head(),
  list: listHash => fixture.feed.list(listHash),
  bootstrap: async options => {
    asked.push({ method: 'bootstrap', options });
    return withIncompleteSigners(await fixture.feed.bootstrap(), options);
  },
  jwks: async options => {
    asked.push({ method: 'jwks', options });
    return withIncompleteSigners(await fixture.feed.jwks(), options);
  },
};

const env = { ENVIRONMENT: 'development', UTS_FEED: feed } as unknown as Env;

beforeEach(() => {
  asked.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const LOOKUP_TIMEOUT_MS = 4_500;
/** `@kilocode/service-token-client`'s batch window before a mint RPC leaves the Worker. */
const STS_MINT_BATCH_WINDOW_MS = 10;

function yieldEventLoop(): Promise<void> {
  return new Promise<void>(resolve => setImmediate(resolve));
}

async function waitForTimeout(
  delayMs: number,
  spy: { mock: { calls: readonly unknown[][] } }
): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    if (spy.mock.calls.some(call => call[1] === delayMs)) return;
    await yieldEventLoop();
  }
  throw new Error(`Timed out waiting for a ${delayMs} ms timer`);
}

function observe<T>(promise: Promise<T>) {
  let settled = false;
  const result = promise.then(
    value => {
      settled = true;
      return { ok: true as const, value };
    },
    error => {
      settled = true;
      return { ok: false as const, error: error as unknown };
    }
  );
  return {
    result,
    get settled() {
      return settled;
    },
  };
}

async function flushMicrotasks(turns = 64): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

function patRequest(address: string): Request {
  return new Request('https://example.test/v1/me', {
    headers: {
      authorization: `Bearer ${createPatString()}`,
      'cf-connecting-ip': address,
    },
  });
}

function stalledStsEnv() {
  const minted = Promise.withResolvers<MintResult>();
  const started = Promise.withResolvers<void>();
  let request: MintRequest | undefined;
  const mintTokens = vi.fn((input: MintRequest) => {
    request = input;
    started.resolve();
    return minted.promise;
  });
  return {
    env: {
      ENVIRONMENT: 'development',
      UTS_FEED: feed,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      STS: { mintTokens },
    } as unknown as Env,
    started: started.promise,
    resolveToken() {
      if (request === undefined) throw new Error('The STS broker was not called');
      minted.resolve({
        status: 'ok',
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued' as const,
          audience,
          scope,
          token: 'minted-uts-pat-lookup-token',
          jti: 'jti-uts-pat-lookup',
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      });
    },
  };
}

function expectAuthenticationUnavailable(
  outcome: { ok: true; value: unknown } | { ok: false; error: unknown }
): void {
  expect(outcome.ok).toBe(false);
  if (outcome.ok) return;
  expect(outcome.error).toBeInstanceOf(V1Failure);
  if (!(outcome.error instanceof V1Failure)) return;
  expect(outcome.error.status).toBe(503);
  expect(outcome.error.code).toBe('authentication_unavailable');
  expect(outcome.error.options.retryable).toBe(true);
  expect(outcome.error.options.retryAfterSeconds).toBe(2);
}

describe('the /v1 UTS trust sources', () => {
  it('asks the feed binding for the incomplete signers on the PAT path', async () => {
    const request = new Request('https://example.test/v1/me', {
      headers: {
        authorization: `Bearer ${createPatString()}`,
        'cf-connecting-ip': '203.0.113.7',
      },
    });

    // The lookup port has no STS binding in this fixture, so the request stops at a retryable 503.
    await expect(authenticateV1(env, request, 'GET /v1/me')).rejects.toMatchObject({
      status: 503,
      code: 'authentication_unavailable',
    });
    expect(asked.some(call => call.method === 'bootstrap')).toBe(true);
    for (const call of asked) expect(call.options).toEqual(ASKED);
  });

  it('preserves the gate insufficient_scope challenge with scope and resource metadata', async () => {
    const token = await fixture.mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sandboxes.v1.read',
    });
    const request = new Request('https://example.test/v1/sandboxes', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });

    const failure = await authenticateV1(env, request, 'POST /v1/sandboxes').catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(V1Failure);
    if (!(failure instanceof V1Failure)) return;
    expect(failure.status).toBe(403);
    expect(failure.code).toBe('insufficient_scope');
    const resourceOrigin = resourceOriginOf(fixture.environment, 'cloud-agent-next');
    expect(resourceOrigin).not.toBeNull();
    expect(failure.response().headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="cloud-agent-next:sandboxes.v1.use", resource_metadata="${resourceOrigin}${UTS_PROTECTED_RESOURCE_METADATA_PATH}"`
    );
  });

  it('answers a retryable 503, not 401, for an incomplete signer of an unknown kid', async () => {
    const token = await fixture.mintWithUnknownKey({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sandboxes.v1.config',
    });
    const request = new Request('https://example.test/v1/me', {
      headers: { authorization: `Bearer ${token}` },
    });

    const failure = await authenticateV1(env, request, 'GET /v1/me').catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(V1Failure);
    if (!(failure instanceof V1Failure)) return;
    expect(failure.status).toBe(503);
    expect(failure.code).toBe('authentication_unavailable');
    expect(failure.options.retryable).toBe(true);
    expect(asked.some(call => call.method === 'jwks')).toBe(true);
    for (const call of asked) expect(call.options).toEqual(ASKED);
  });

  it('preserves the gate invalid_token challenge on explicit 401 refusals', async () => {
    const legacy = `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.e30.c2ln`;
    const resourceOrigin = resourceOriginOf(fixture.environment, 'cloud-agent-next');
    expect(resourceOrigin).not.toBeNull();
    const expectedChallenge = `Bearer error="invalid_token", resource_metadata="${resourceOrigin}${UTS_PROTECTED_RESOURCE_METADATA_PATH}"`;
    const cases = [
      {
        name: 'organization bot key',
        authorization: `Bearer kilo_bot_${'a'.repeat(49)}`,
        message: 'Organization bot keys are not accepted by the sandbox API',
      },
      {
        name: 'legacy token',
        authorization: `Bearer ${legacy}`,
        message: 'Only UTS access tokens and personal access tokens are accepted',
      },
      {
        name: 'PAT without a client address',
        authorization: `Bearer ${createPatString()}`,
        message: 'The request has no client address',
      },
      {
        name: 'malformed authorization',
        authorization: 'Basic not-a-bearer',
        message: 'The credential is malformed',
      },
    ];

    for (const testCase of cases) {
      const request = new Request('https://example.test/v1/me', {
        headers: { authorization: testCase.authorization },
      });
      const failure = await authenticateV1(env, request, 'GET /v1/me').catch(
        (error: unknown) => error
      );
      expect(failure, testCase.name).toBeInstanceOf(V1Failure);
      if (!(failure instanceof V1Failure)) continue;
      expect(failure.status, testCase.name).toBe(401);
      expect(failure.code, testCase.name).toBe('unauthorized');
      expect(failure.message, testCase.name).toBe(testCase.message);
      expect(failure.response().headers.get('www-authenticate'), testCase.name).toBe(
        expectedChallenge
      );
    }
  });
});

describe('the /v1 PAT lookup deadline', () => {
  it('aborts a stalled STS token read at the lookup deadline and ignores a token minted at 4,600 ms', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      now: Date.now(),
    });
    try {
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      const fetchSpy = vi.fn(async () => new Response(null, { status: 503 }));
      vi.stubGlobal('fetch', fetchSpy);
      const broker = stalledStsEnv();
      const observed = observe(authenticateV1(broker.env, patRequest('203.0.113.8'), 'GET /v1/me'));
      await waitForTimeout(STS_MINT_BATCH_WINDOW_MS, setTimeoutSpy);
      await vi.advanceTimersByTimeAsync(STS_MINT_BATCH_WINDOW_MS);
      await broker.started;
      await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS - STS_MINT_BATCH_WINDOW_MS - 1);
      expect(observed.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(observed.settled).toBe(true);

      // The broker answers after the deadline with a valid token; no outbound lookup may follow.
      await vi.advanceTimersByTimeAsync(100);
      broker.resolveToken();
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      expectAuthenticationUnavailable(await observed.result);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('keeps the verifier lookup refusal when the STS broker resolves a valid token at 5,100 ms', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      now: Date.now(),
    });
    try {
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      const fetchSpy = vi.fn(async () => new Response(null, { status: 503 }));
      vi.stubGlobal('fetch', fetchSpy);
      const broker = stalledStsEnv();
      const observed = observe(authenticateV1(broker.env, patRequest('203.0.113.9'), 'GET /v1/me'));
      await waitForTimeout(STS_MINT_BATCH_WINDOW_MS, setTimeoutSpy);
      await vi.advanceTimersByTimeAsync(STS_MINT_BATCH_WINDOW_MS);
      await broker.started;
      await vi.advanceTimersByTimeAsync(PAT_LOOKUP_TIMEOUT_MS - STS_MINT_BATCH_WINDOW_MS);
      await flushMicrotasks();
      expect(observed.settled).toBe(true);

      // The broker answers past both deadlines; no outbound lookup may follow.
      await vi.advanceTimersByTimeAsync(100);
      broker.resolveToken();
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      expectAuthenticationUnavailable(await observed.result);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
