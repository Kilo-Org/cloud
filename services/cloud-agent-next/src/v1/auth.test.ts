import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resourceOriginOf,
  SANDBOX_V1_SCOPES,
  UTS_FACTORY_WORKFLOW_VERIFY_PATH,
  UTS_PAT_LOOKUP_PATH,
  UTS_PROTECTED_RESOURCE_METADATA_PATH,
  type FeedReaderBinding,
} from '@kilocode/uts-contracts';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { createPatString, PAT_LOOKUP_TIMEOUT_MS } from '@kilocode/verify';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import type * as KiloTokenAuth from '@kilocode/worker-utils/kilo-token-auth';
import type { Env } from '../types.js';
import { logger } from '../logger.js';
import { authenticateV1, clearAccountRevalidationCache, v1InvalidTokenChallenge } from './auth.js';
import { V1Failure } from './errors.js';

vi.mock('@kilocode/worker-utils/kilo-token-auth', async importActual => {
  const actual = await importActual<typeof KiloTokenAuth>();
  return { ...actual, findKiloUserPepper: vi.fn() };
});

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
  spy: { mock: { calls: readonly unknown[][] } },
  timeoutMs = 2_500
): Promise<void> {
  // The work before the timer includes real WebCrypto hashing, which fake
  // timers do not advance. Wait on the real clock instead of a fixed number of
  // event-loop turns so a loaded runner cannot exhaust the loop before the
  // timer is scheduled. `vi.getRealSystemTime()` stays on Date.now even while
  // fake timers are installed, and the deadline stays well below both the
  // Vitest default and configured test timeouts so a missing timer surfaces its
  // own diagnostic instead of hanging until the test runner kills it.
  const recorded = () => spy.mock.calls.some(call => call[1] === delayMs);
  const deadline = vi.getRealSystemTime() + timeoutMs;
  while (vi.getRealSystemTime() < deadline) {
    if (recorded()) return;
    await yieldEventLoop();
  }
  // The timer can be recorded during the final yield, after the loop condition
  // has already been decided by the real clock crossing the deadline.
  if (recorded()) return;
  throw new Error(`Timed out after ${timeoutMs} ms waiting for a ${delayMs} ms timer`);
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

function lookupEnv(overrides: Record<string, unknown> = {}) {
  const mintTokens = vi.fn(async (input: MintRequest): Promise<MintResult> => ({
    status: 'ok',
    tokens: input.tokens.map(({ audience, scope }) => ({
      status: 'issued' as const,
      audience,
      scope,
      token: 'minted-uts-pat-lookup-token',
      jti: 'jti-uts-pat-lookup',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  }));
  return {
    env: {
      ENVIRONMENT: 'development',
      UTS_FEED: feed,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      STS: { mintTokens },
      ...overrides,
    } as unknown as Env,
    mintTokens,
  };
}

function capturePatLookupDiagnostics() {
  const warn = vi.fn();
  const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ warn } as never);
  const fields = () => withFields.mock.calls.map(([logged]) => logged as Record<string, unknown>);
  return {
    warn,
    withFields,
    fields,
    events: () =>
      fields().filter(
        logged => logged.diagnosticEvent === 'cloud_agent_sandbox_v1_pat_lookup_failed'
      ),
  };
}

function patWithAddress(address: string) {
  const token = createPatString();
  return {
    token,
    request: new Request('https://example.test/v1/me', {
      headers: {
        authorization: `Bearer ${token}`,
        'cf-connecting-ip': address,
      },
    }),
  };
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

  it('refuses a read-only credential on full tool output reads while keeping passive reads available', async () => {
    const token = await fixture.mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sandboxes.v1.read',
    });
    const toolRequest = new Request('https://example.test/v1/chats/chat-1/tools/part', {
      headers: { authorization: `Bearer ${token}` },
    });

    const failure = await authenticateV1(env, toolRequest, 'GET /v1/chats/:id/tools/:ref').catch(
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

    for (const routeId of [
      'GET /v1/chats/:id/turns/:messageId/digest',
      'GET /v1/chats/:id/events',
    ] as const) {
      const outcome = await authenticateV1(env, toolRequest, routeId).catch(
        (error: unknown) => error
      );
      expect(outcome instanceof V1Failure && outcome.code === 'insufficient_scope').toBe(false);
    }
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

  it('builds a 401 invalid_token challenge naming metadata only when metadata is served', () => {
    const resourceOrigin = resourceOriginOf(fixture.environment, 'cloud-agent-next');
    expect(resourceOrigin).not.toBeNull();
    expect(v1InvalidTokenChallenge(env)).toBe(
      `Bearer error="invalid_token", resource_metadata="${resourceOrigin}${UTS_PROTECTED_RESOURCE_METADATA_PATH}"`
    );
    expect(v1InvalidTokenChallenge({ ENVIRONMENT: 'development' } as unknown as Env)).toBe(
      'Bearer error="invalid_token"'
    );
    expect(v1InvalidTokenChallenge({ ENVIRONMENT: 'test', UTS_FEED: feed } as unknown as Env)).toBe(
      'Bearer error="invalid_token"'
    );
  });

  it('includes invalid_token and resource metadata on a post-gate 401', async () => {
    clearAccountRevalidationCache();
    const resourceOrigin = resourceOriginOf(fixture.environment, 'cloud-agent-next');
    expect(resourceOrigin).not.toBeNull();
    const token = await fixture.mint({
      aud: 'cloud-agent-next',
      scope: SANDBOX_V1_SCOPES.config,
      sub: 'post-gate-missing-account',
    });
    vi.mocked(findKiloUserPepper).mockResolvedValueOnce(undefined);
    const targetEnv = {
      ENVIRONMENT: 'development',
      UTS_FEED: feed,
      HYPERDRIVE: { connectionString: 'postgres://synthetic' },
    } as unknown as Env;
    const request = new Request('https://example.test/v1/me', {
      headers: { authorization: `Bearer ${token}` },
    });

    const failure = await authenticateV1(targetEnv, request, 'GET /v1/me').catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(V1Failure);
    if (!(failure instanceof V1Failure)) return;
    expect(failure.status).toBe(401);
    expect(failure.code).toBe('unauthorized');
    expect(failure.response().headers.get('www-authenticate')).toBe(
      `Bearer error="invalid_token", resource_metadata="${resourceOrigin}${UTS_PROTECTED_RESOURCE_METADATA_PATH}"`
    );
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
  it('fails its timer wait helper instead of hanging when fake timers never schedule the timer', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      now: Date.now(),
    });
    try {
      const spy = { mock: { calls: [] as unknown[][] } };
      await expect(waitForTimeout(STS_MINT_BATCH_WINDOW_MS, spy, 20)).rejects.toThrow(
        `Timed out after 20 ms waiting for a ${STS_MINT_BATCH_WINDOW_MS} ms timer`
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts a stalled STS token read at the lookup deadline and ignores a token minted at 4,600 ms', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      now: Date.now(),
    });
    try {
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      const fetchSpy = vi.fn(async () => new Response(null, { status: 503 }));
      vi.stubGlobal('fetch', fetchSpy);
      const logs = capturePatLookupDiagnostics();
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
      const events = logs.events();
      expect(events).toContainEqual(
        expect.objectContaining({
          reason: 'timeout',
          errorName: 'TimeoutError',
          aborted: true,
        })
      );
      expect(events.some(event => event.reason === 'sts_token_unavailable')).toBe(false);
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
      const logs = capturePatLookupDiagnostics();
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
      const events = logs.events();
      expect(events).toContainEqual(
        expect.objectContaining({
          reason: 'timeout',
          errorName: 'TimeoutError',
          aborted: true,
        })
      );
      expect(events.some(event => event.reason === 'sts_token_unavailable')).toBe(false);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('the /v1 PAT lookup diagnostics', () => {
  it('attributes transport errors without logging content or credentials', async () => {
    const { env: targetEnv } = lookupEnv();
    const { token, request } = patWithAddress('203.0.113.40');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('private_transport_detail');
      })
    );
    const logs = capturePatLookupDiagnostics();

    await expect(authenticateV1(targetEnv, request, 'GET /v1/me')).rejects.toMatchObject({
      status: 503,
    });

    expect(logs.events()).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'cloud_agent_sandbox_v1_pat_lookup_failed',
        logTag: 'sandbox_control',
        reason: 'transport_error',
        errorName: 'TypeError',
        aborted: false,
      })
    );
    const serialized = JSON.stringify(logs.withFields.mock.calls);
    expect(serialized).not.toContain('private_transport_detail');
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain('minted-uts-pat-lookup-token');
    expect(logs.warn).toHaveBeenCalledWith('Sandbox control diagnostic');
  });

  it('attributes HTTP 429 responses with retry-after metadata', async () => {
    const { env: targetEnv } = lookupEnv();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('slow down', { status: 429, headers: { 'retry-after': '7' } }))
    );
    const logs = capturePatLookupDiagnostics();

    await expect(
      authenticateV1(targetEnv, patRequest('203.0.113.41'), 'GET /v1/me')
    ).rejects.toMatchObject({ status: 503 });

    expect(logs.events()).toContainEqual(
      expect.objectContaining({
        reason: 'http_rate_limited',
        httpStatus: 429,
        retryAfterSeconds: 7,
      })
    );
  });

  it('attributes non-200 responses and body cancel failures without masking the status', async () => {
    const { env: targetEnv } = lookupEnv();
    const body = new ReadableStream({
      cancel() {
        throw new Error('private_cancel_detail');
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 502, statusText: 'Bad Gateway' }))
    );
    const logs = capturePatLookupDiagnostics();

    await expect(
      authenticateV1(targetEnv, patRequest('203.0.113.42'), 'GET /v1/me')
    ).rejects.toMatchObject({ status: 503 });

    const events = logs.events();
    expect(events).toContainEqual(
      expect.objectContaining({ reason: 'http_error', httpStatus: 502 })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        reason: 'body_cancel_failed',
        httpStatus: 502,
        errorName: 'Error',
      })
    );
    expect(JSON.stringify(logs.withFields.mock.calls)).not.toContain('private_cancel_detail');
  });

  it('attributes malformed JSON responses as invalid_json', async () => {
    const { env: targetEnv } = lookupEnv();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not-json-private-body', { status: 200 }))
    );
    const logs = capturePatLookupDiagnostics();

    await expect(
      authenticateV1(targetEnv, patRequest('203.0.113.43'), 'GET /v1/me')
    ).rejects.toMatchObject({ status: 503 });

    expect(logs.events()).toContainEqual(
      expect.objectContaining({
        reason: 'invalid_json',
        httpStatus: 200,
        errorName: 'SyntaxError',
      })
    );
    expect(JSON.stringify(logs.withFields.mock.calls)).not.toContain('not-json-private-body');
  });

  it('attributes a missing response body distinctly from invalid_json', async () => {
    const { env: targetEnv } = lookupEnv();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 200 }))
    );
    const logs = capturePatLookupDiagnostics();

    await expect(
      authenticateV1(targetEnv, patRequest('203.0.113.52'), 'GET /v1/me')
    ).rejects.toMatchObject({ status: 503 });

    const events = logs.events();
    expect(events).toContainEqual(
      expect.objectContaining({
        reason: 'response_body_missing',
        httpStatus: 200,
        aborted: false,
      })
    );
    expect(events.some(event => event.reason === 'invalid_json')).toBe(false);
    expect(events.some(event => event.reason === 'body_cancel_failed')).toBe(false);
  });

  it('attributes oversized response bodies distinctly from invalid_json', async () => {
    const { env: targetEnv } = lookupEnv();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(64 * 1024 + 1), { status: 200 }))
    );
    const logs = capturePatLookupDiagnostics();

    await expect(
      authenticateV1(targetEnv, patRequest('203.0.113.53'), 'GET /v1/me')
    ).rejects.toMatchObject({ status: 503 });

    const events = logs.events();
    expect(events).toContainEqual(
      expect.objectContaining({
        reason: 'response_body_too_large',
        httpStatus: 200,
        aborted: false,
      })
    );
    expect(events.some(event => event.reason === 'invalid_json')).toBe(false);
    expect(events.some(event => event.reason === 'body_cancel_failed')).toBe(false);
  });

  it('attributes non-UTF-8 response bodies distinctly from invalid_json', async () => {
    const { env: targetEnv } = lookupEnv();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([0xff]), { status: 200 }))
    );
    const logs = capturePatLookupDiagnostics();

    await expect(
      authenticateV1(targetEnv, patRequest('203.0.113.54'), 'GET /v1/me')
    ).rejects.toMatchObject({ status: 503 });

    const events = logs.events();
    expect(events).toContainEqual(
      expect.objectContaining({
        reason: 'response_body_invalid_utf8',
        httpStatus: 200,
        aborted: false,
      })
    );
    expect(events.some(event => event.reason === 'invalid_json')).toBe(false);
    expect(events.some(event => event.reason === 'body_cancel_failed')).toBe(false);
  });

  it('attributes mid-body transport failures as transport_error', async () => {
    const { env: targetEnv } = lookupEnv();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new TypeError('private_body_transport_detail'));
          },
        });
        return new Response(stream, { status: 200 });
      })
    );
    const logs = capturePatLookupDiagnostics();

    await expect(
      authenticateV1(targetEnv, patRequest('203.0.113.49'), 'GET /v1/me')
    ).rejects.toMatchObject({ status: 503 });

    const events = logs.events();
    expect(events).toContainEqual(
      expect.objectContaining({
        reason: 'transport_error',
        httpStatus: 200,
        errorName: 'TypeError',
        aborted: false,
      })
    );
    expect(events.some(event => event.reason === 'invalid_json')).toBe(false);
    expect(events.some(event => event.reason === 'body_cancel_failed')).toBe(false);
    expect(JSON.stringify(logs.withFields.mock.calls)).not.toContain(
      'private_body_transport_detail'
    );
  });

  it('routes a mid-body AbortError to abort classification', async () => {
    const { env: targetEnv } = lookupEnv();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new DOMException('private_body_abort_detail', 'AbortError'));
          },
        });
        return new Response(stream, { status: 200 });
      })
    );
    const logs = capturePatLookupDiagnostics();

    await expect(
      authenticateV1(targetEnv, patRequest('203.0.113.50'), 'GET /v1/me')
    ).rejects.toMatchObject({ status: 503 });

    const events = logs.events();
    expect(events).toContainEqual(
      expect.objectContaining({
        reason: 'aborted',
        errorName: 'AbortError',
        aborted: true,
      })
    );
    expect(events.some(event => event.reason === 'transport_error')).toBe(false);
    expect(JSON.stringify(logs.withFields.mock.calls)).not.toContain('private_body_abort_detail');
  });

  it('routes a mid-body TimeoutError to timeout classification', async () => {
    const { env: targetEnv } = lookupEnv();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new DOMException('private_body_timeout_detail', 'TimeoutError'));
          },
        });
        return new Response(stream, { status: 200 });
      })
    );
    const logs = capturePatLookupDiagnostics();

    await expect(
      authenticateV1(targetEnv, patRequest('203.0.113.51'), 'GET /v1/me')
    ).rejects.toMatchObject({ status: 503 });

    const events = logs.events();
    expect(events).toContainEqual(
      expect.objectContaining({
        reason: 'timeout',
        errorName: 'TimeoutError',
        aborted: true,
      })
    );
    expect(events.some(event => event.reason === 'transport_error')).toBe(false);
    expect(JSON.stringify(logs.withFields.mock.calls)).not.toContain('private_body_timeout_detail');
  });

  it('attributes schema mismatches with bounded issue counts', async () => {
    const { env: targetEnv } = lookupEnv();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ status: 'found', record: { privateField: 'do-not-log-record' } })
      )
    );
    const logs = capturePatLookupDiagnostics();

    await expect(
      authenticateV1(targetEnv, patRequest('203.0.113.44'), 'GET /v1/me')
    ).rejects.toMatchObject({ status: 503 });

    const event = logs.events().find(entry => entry.reason === 'invalid_response_schema');
    expect(event).toMatchObject({ httpStatus: 200 });
    expect(event?.issueCount).toBeGreaterThan(0);
    expect(JSON.stringify(logs.withFields.mock.calls)).not.toContain('do-not-log-record');
  });

  it('attributes STS token unavailability', async () => {
    const { env: targetEnv } = lookupEnv({ STS: undefined });
    const logs = capturePatLookupDiagnostics();

    await expect(
      authenticateV1(targetEnv, patRequest('203.0.113.45'), 'GET /v1/me')
    ).rejects.toMatchObject({ status: 503 });

    expect(logs.events()).toContainEqual(
      expect.objectContaining({
        reason: 'sts_token_unavailable',
        stsReason: 'sts_binding_missing',
        aborted: false,
      })
    );
  });

  it('classifies an aborted fetch as aborted', async () => {
    const { env: targetEnv } = lookupEnv();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException('private_abort_detail', 'AbortError');
      })
    );
    const logs = capturePatLookupDiagnostics();

    await expect(
      authenticateV1(targetEnv, patRequest('203.0.113.46'), 'GET /v1/me')
    ).rejects.toMatchObject({ status: 503 });

    expect(logs.events()).toContainEqual(
      expect.objectContaining({
        reason: 'aborted',
        errorName: 'AbortError',
        aborted: true,
      })
    );
    expect(JSON.stringify(logs.withFields.mock.calls)).not.toContain('private_abort_detail');
  });

  it('classifies a stalled lookup timeout as timeout', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      now: Date.now(),
    });
    try {
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      const logs = capturePatLookupDiagnostics();
      const { env: targetEnv } = lookupEnv();
      const fetchStarted = Promise.withResolvers<void>();
      vi.stubGlobal(
        'fetch',
        vi.fn((_url: string | URL | Request, init?: RequestInit) => {
          fetchStarted.resolve();
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason ?? new Error('aborted')),
              { once: true }
            );
          });
        })
      );
      const observed = observe(authenticateV1(targetEnv, patRequest('203.0.113.47'), 'GET /v1/me'));
      await waitForTimeout(STS_MINT_BATCH_WINDOW_MS, setTimeoutSpy);
      await vi.advanceTimersByTimeAsync(STS_MINT_BATCH_WINDOW_MS);
      await fetchStarted.promise;
      await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS);
      await flushMicrotasks();
      expect(observed.settled).toBe(true);
      expectAuthenticationUnavailable(await observed.result);
      expect(logs.events()).toContainEqual(
        expect.objectContaining({
          reason: 'timeout',
          errorName: 'TimeoutError',
          aborted: true,
        })
      );
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('classifies a mid-body timeout as timeout rather than invalid_json', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      now: Date.now(),
    });
    try {
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      const logs = capturePatLookupDiagnostics();
      const { env: targetEnv } = lookupEnv();
      const fetchStarted = Promise.withResolvers<void>();
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
          fetchStarted.resolve();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener(
                'abort',
                () => controller.error(init.signal?.reason ?? new Error('aborted')),
                { once: true }
              );
            },
          });
          return new Response(stream, { status: 200 });
        })
      );
      const observed = observe(authenticateV1(targetEnv, patRequest('203.0.113.48'), 'GET /v1/me'));
      await waitForTimeout(STS_MINT_BATCH_WINDOW_MS, setTimeoutSpy);
      await vi.advanceTimersByTimeAsync(STS_MINT_BATCH_WINDOW_MS);
      await fetchStarted.promise;
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS);
      await flushMicrotasks();
      expect(observed.settled).toBe(true);
      expectAuthenticationUnavailable(await observed.result);
      const events = logs.events();
      expect(events).toContainEqual(
        expect.objectContaining({
          reason: 'timeout',
          errorName: 'TimeoutError',
          aborted: true,
        })
      );
      expect(events.some(event => event.reason === 'invalid_json')).toBe(false);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('the /v1 identity-service trace context propagation', () => {
  const VALID_TRACEPARENT = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
  const VALID_TRACESTATE = 'vendor=trace-value';
  const ORG_ID = crypto.randomUUID();
  const GRANT_ID = crypto.randomUUID();
  const traceCases: {
    label: string;
    headers: Record<string, string>;
    expectedTraceparent: string | undefined;
    expectedTracestate: string | undefined;
  }[] = [
    {
      label: 'valid traceparent and tracestate',
      headers: { traceparent: VALID_TRACEPARENT, tracestate: VALID_TRACESTATE },
      expectedTraceparent: VALID_TRACEPARENT,
      expectedTracestate: VALID_TRACESTATE,
    },
    {
      label: 'malformed traceparent',
      headers: {
        traceparent: `ff-${'4'.repeat(32)}-${'5'.repeat(16)}-01`,
        tracestate: VALID_TRACESTATE,
      },
      expectedTraceparent: undefined,
      expectedTracestate: undefined,
    },
    {
      label: 'invalid tracestate',
      headers: { traceparent: VALID_TRACEPARENT, tracestate: 'vendor=bad\tvalue' },
      expectedTraceparent: VALID_TRACEPARENT,
      expectedTracestate: undefined,
    },
    {
      label: 'oversized tracestate',
      headers: { traceparent: VALID_TRACEPARENT, tracestate: 'a'.repeat(513) },
      expectedTraceparent: VALID_TRACEPARENT,
      expectedTracestate: undefined,
    },
    {
      label: 'absent trace headers',
      headers: {},
      expectedTraceparent: undefined,
      expectedTracestate: undefined,
    },
  ];

  function captureIdentityFetch() {
    const calls: { url: string; headers: Headers }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        calls.push({ url, headers: new Headers(init?.headers) });
        return new Response(null, { status: 403 });
      })
    );
    return calls;
  }

  it.each(traceCases)(
    'forwards $label on the PAT lookup',
    async ({ headers, expectedTraceparent, expectedTracestate }) => {
      const { env: targetEnv } = lookupEnv();
      const calls = captureIdentityFetch();
      const token = createPatString();
      const request = new Request('https://example.test/v1/me', {
        headers: {
          authorization: `Bearer ${token}`,
          'cf-connecting-ip': '203.0.113.60',
          ...headers,
        },
      });

      await expect(authenticateV1(targetEnv, request, 'GET /v1/me')).rejects.toMatchObject({
        status: 503,
      });

      const lookup = calls.find(call => new URL(call.url).pathname === UTS_PAT_LOOKUP_PATH);
      expect(lookup).toBeDefined();
      if (lookup === undefined) return;
      expect(lookup.headers.get('authorization')).toBe('Bearer minted-uts-pat-lookup-token');
      expect(lookup.headers.get('content-type')).toBe('application/json');
      expect(lookup.headers.get('accept')).toBe('application/json');
      expect(lookup.headers.get('traceparent')).toBe(expectedTraceparent ?? null);
      expect(lookup.headers.get('tracestate')).toBe(expectedTracestate ?? null);
    }
  );

  it.each(traceCases)(
    'forwards $label on the factory grant verification',
    async ({ headers, expectedTraceparent, expectedTracestate }) => {
      const { env: targetEnv } = lookupEnv();
      const calls = captureIdentityFetch();
      const iat = Math.floor(Date.now() / 1000);
      const token = await fixture.mint({
        aud: 'cloud-agent-next',
        sub: 'user-1',
        org: ORG_ID,
        client_id: 'kilo-web',
        scope: SANDBOX_V1_SCOPES.use,
        workflow_grant: true,
        sid: GRANT_ID,
        req: 'factory',
        act: { sub: 'factory' },
        iat,
        exp: iat + 300,
      });
      const request = new Request('https://example.test/v1/sandboxes', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-kilocode-organizationid': ORG_ID,
          ...headers,
        },
      });

      await expect(authenticateV1(targetEnv, request, 'POST /v1/sandboxes')).rejects.toMatchObject({
        status: 403,
      });

      const verification = calls.find(
        call => new URL(call.url).pathname === UTS_FACTORY_WORKFLOW_VERIFY_PATH
      );
      expect(verification).toBeDefined();
      if (verification === undefined) return;
      expect(verification.headers.get('authorization')).toBe('Bearer minted-uts-pat-lookup-token');
      expect(verification.headers.get('content-type')).toBe('application/json');
      expect(verification.headers.get('traceparent')).toBe(expectedTraceparent ?? null);
      expect(verification.headers.get('tracestate')).toBe(expectedTracestate ?? null);
    }
  );
});
