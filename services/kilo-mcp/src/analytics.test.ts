import type * as NodeCryptoModule from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANONYMOUS_DISTINCT_ID,
  buildCapturePayload,
  callRejectedEvent,
  classifyToolError,
  createMcpAnalytics,
  extractSchemaLocationsFromError,
  clearSessionHashCache,
  hashSessionId,
  hashSessionIdSync,
  oauthSignInEvent,
  queryShape,
  SESSION_HASH_CACHE_MAX_ENTRIES,
  SESSION_HASH_CACHE_TTL_MS,
  SESSION_HASH_MAX_CACHE_KEY_LENGTH,
  searchPerformedEvent,
  sessionStartedEvent,
  toolCalledEvent,
} from './analytics';
import type {
  AnalyticsIdentity,
  CapturePayload,
  McpAnalytics,
  McpAnalyticsEvent,
  SearchPerformedInput,
} from './analytics';
import { JsonRpcFailure } from './types';

const cryptoState = vi.hoisted(() => ({ createHashCalls: 0, failuresRemaining: 0 }));

vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof NodeCryptoModule>();
  return {
    ...actual,
    createHash: (...args: Parameters<typeof actual.createHash>) => {
      cryptoState.createHashCalls += 1;
      if (cryptoState.failuresRemaining > 0) {
        cryptoState.failuresRemaining -= 1;
        throw new Error('hash unavailable');
      }
      return actual.createHash(...args);
    },
  };
});

beforeEach(() => {
  clearSessionHashCache();
  cryptoState.createHashCalls = 0;
  cryptoState.failuresRemaining = 0;
});

afterEach(() => {
  vi.useRealTimers();
  clearSessionHashCache();
});

const identity: AnalyticsIdentity = { kiloUserId: 'user-123', organizationId: 'org-123' };
const personalIdentity: AnalyticsIdentity = { kiloUserId: 'user-456', organizationId: null };

const API_KEY = 'phc_test_key';
const POSTHOG_URL = 'https://us.i.posthog.com/i/v0/e/';

/** The full capture property set is compared, never a subset. */
function expectExactKeys(payload: CapturePayload, expected: string[]): void {
  expect(Object.keys(payload.properties).sort()).toEqual([...expected].sort());
}

const BASE_AUTH = ['feature', '$lib', 'userId', 'organizationId'];
const BASE_ANON = ['feature', '$lib', '$process_person_profile'];

type BatchEvent = {
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
  timestamp: string;
};
type BatchBody = { api_key: string; batch: BatchEvent[] };

function parseBatchBody(init: RequestInit | undefined): BatchBody {
  return JSON.parse(typeof init?.body === 'string' ? init.body : '') as BatchBody;
}

describe('event builders: property allowlists', () => {
  it('sessionStartedEvent emits only protocolVersion, clientName, and the shared context', () => {
    const payload = buildCapturePayload(
      sessionStartedEvent({ identity, protocolVersion: '2025-06-18', clientName: 'kilo-cli' }),
      API_KEY
    );
    expect(payload.event).toBe('kilo_mcp_session_started');
    expectExactKeys(payload, [...BASE_AUTH, 'protocolVersion', 'clientName']);
  });

  it('sessionStartedEvent omits absent optional properties', () => {
    const payload = buildCapturePayload(sessionStartedEvent({ identity }), API_KEY);
    expectExactKeys(payload, BASE_AUTH);
  });

  it('toolCalledEvent emits tool, success, errorClass, latencyMs, and path when present', () => {
    const payload = buildCapturePayload(
      toolCalledEvent({
        identity,
        tool: 'call',
        path: 'organizations.list',
        success: true,
        errorClass: 'none',
        latencyMs: 12,
      }),
      API_KEY
    );
    expect(payload.event).toBe('kilo_mcp_tool_called');
    expectExactKeys(payload, [...BASE_AUTH, 'tool', 'success', 'errorClass', 'latencyMs', 'path']);
  });

  it('toolCalledEvent omits path when absent', () => {
    const payload = buildCapturePayload(
      toolCalledEvent({
        identity,
        tool: 'search',
        success: false,
        errorClass: 'invalid_params',
        latencyMs: 3,
      }),
      API_KEY
    );
    expectExactKeys(payload, [...BASE_AUTH, 'tool', 'success', 'errorClass', 'latencyMs']);
  });

  it('searchPerformedEvent emits only the query shape and hit metadata', () => {
    const payload = buildCapturePayload(
      searchPerformedEvent({
        identity,
        hitCount: 3,
        empty: false,
        queryTokenCount: 2,
        queryCharBucket: '17-64',
        limit: 10,
      }),
      API_KEY
    );
    expect(payload.event).toBe('kilo_mcp_search_performed');
    expectExactKeys(payload, [
      ...BASE_AUTH,
      'hitCount',
      'empty',
      'queryTokenCount',
      'queryCharBucket',
      'limit',
    ]);

    const detailed = buildCapturePayload(
      searchPerformedEvent({
        identity,
        hitCount: 2,
        empty: false,
        queryTokenCount: 2,
        queryCharBucket: '17-64',
        limit: 10,
        topPaths: ['organizations.list', 'credits.getBalance'],
        usedSemantic: true,
        sessionHash: '0123456789abcdef',
      }),
      API_KEY
    );
    expectExactKeys(detailed, [
      ...BASE_AUTH,
      'hitCount',
      'empty',
      'queryTokenCount',
      'queryCharBucket',
      'limit',
      'topPaths',
      'usedSemantic',
      'sessionHash',
    ]);
  });

  it('callRejectedEvent emits reason and path when present', () => {
    const payload = buildCapturePayload(
      callRejectedEvent({ identity, reason: 'unknown_path', path: 'nope.missing' }),
      API_KEY
    );
    expect(payload.event).toBe('kilo_mcp_call_rejected');
    expectExactKeys(payload, [...BASE_AUTH, 'reason', 'path']);
  });

  it('callRejectedEvent omits path when absent', () => {
    const payload = buildCapturePayload(
      callRejectedEvent({ identity, reason: 'auth_failure' }),
      API_KEY
    );
    expectExactKeys(payload, [...BASE_AUTH, 'reason']);
  });

  it('oauthSignInEvent selects the event by phase and emits clientId/reason when present', () => {
    const started = buildCapturePayload(
      oauthSignInEvent({ identity, phase: 'started', clientId: 'client-1' }),
      API_KEY
    );
    expect(started.event).toBe('kilo_mcp_oauth_sign_in_started');
    expectExactKeys(started, [...BASE_AUTH, 'phase', 'clientId']);

    const succeeded = buildCapturePayload(
      oauthSignInEvent({ identity, phase: 'succeeded' }),
      API_KEY
    );
    expect(succeeded.event).toBe('kilo_mcp_oauth_sign_in_succeeded');
    expectExactKeys(succeeded, [...BASE_AUTH, 'phase']);

    const failed = buildCapturePayload(
      oauthSignInEvent({ identity, phase: 'failed', reason: 'access_denied' }),
      API_KEY
    );
    expect(failed.event).toBe('kilo_mcp_oauth_sign_in_failed');
    expectExactKeys(failed, [...BASE_AUTH, 'phase', 'reason']);
  });

  it('oauthSignInEvent carries the failure detail only when one is given', () => {
    const withDetail = buildCapturePayload(
      oauthSignInEvent({
        identity: null,
        phase: 'failed',
        reason: 'invalid_grant',
        detail: 'client_id_mismatch',
      }),
      API_KEY
    );
    expect(withDetail.properties['detail']).toBe('client_id_mismatch');
    expectExactKeys(withDetail, [...BASE_ANON, 'phase', 'reason', 'detail']);

    const withoutDetail = buildCapturePayload(
      oauthSignInEvent({ identity: null, phase: 'succeeded' }),
      API_KEY
    );
    expect(withoutDetail.properties['detail']).toBeUndefined();
  });

  it('oauthSignInEvent carries attribution as properties and stays anonymous', () => {
    const verified = buildCapturePayload(
      oauthSignInEvent({
        identity: null,
        phase: 'failed',
        reason: 'invalid_grant',
        detail: 'grant_not_found',
        tokenUserId: 'user-7',
      }),
      API_KEY
    );
    expect(verified.distinct_id).toBe(ANONYMOUS_DISTINCT_ID);
    expect(verified.properties['tokenUserId']).toBe('user-7');
    expect(verified.properties['unverifiedTokenUserId']).toBeUndefined();
    expect(verified.properties['userId']).toBeUndefined();
    expect(verified.properties['$process_person_profile']).toBe(false);
    expectExactKeys(verified, [...BASE_ANON, 'phase', 'reason', 'detail', 'tokenUserId']);

    const unverified = buildCapturePayload(
      oauthSignInEvent({
        identity: null,
        phase: 'failed',
        reason: 'invalid_grant',
        detail: 'grant_not_found',
        unverifiedTokenUserId: 'user-9',
      }),
      API_KEY
    );
    expect(unverified.distinct_id).toBe(ANONYMOUS_DISTINCT_ID);
    expect(unverified.properties['unverifiedTokenUserId']).toBe('user-9');
    expect(unverified.properties['tokenUserId']).toBeUndefined();
    expect(unverified.properties['$process_person_profile']).toBe(false);
    expectExactKeys(unverified, [
      ...BASE_ANON,
      'phase',
      'reason',
      'detail',
      'unverifiedTokenUserId',
    ]);
  });
});

describe('identity binding', () => {
  it('binds authenticated events to the user and the organization', () => {
    const payload = buildCapturePayload(
      callRejectedEvent({ identity, reason: 'schema_invalid' }),
      API_KEY
    );
    expect(payload.distinct_id).toBe(identity.kiloUserId);
    expect(payload.properties['userId']).toBe(identity.kiloUserId);
    expect(payload.properties['organizationId']).toBe(identity.organizationId);
  });

  it('omits organizationId when the identity has no organization', () => {
    const payload = buildCapturePayload(
      sessionStartedEvent({ identity: personalIdentity }),
      API_KEY
    );
    expect(payload.distinct_id).toBe('user-456');
    expect(payload.properties).toHaveProperty('userId', 'user-456');
    expect(payload.properties).not.toHaveProperty('organizationId');
  });

  it('null identity uses the anonymous id, creates no person, and has no userId', () => {
    const payload = buildCapturePayload(
      searchPerformedEvent({
        identity: null,
        hitCount: 0,
        empty: true,
        queryTokenCount: 1,
        queryCharBucket: '1-16',
        limit: 10,
      }),
      API_KEY
    );
    expect(payload.distinct_id).toBe(ANONYMOUS_DISTINCT_ID);
    expect(payload.distinct_id).toBe('kilo-mcp-anonymous');
    expect(payload.properties['$process_person_profile']).toBe(false);
    expect(payload.properties).not.toHaveProperty('userId');
    expect(payload.properties).not.toHaveProperty('organizationId');
    expectExactKeys(payload, [
      ...BASE_ANON,
      'hitCount',
      'empty',
      'queryTokenCount',
      'queryCharBucket',
      'limit',
    ]);
  });
});

describe('secret absence', () => {
  const SENTINEL_QUERY = 'SENTINEL-QUERY-9f';
  const SENTINEL_AUTH = 'Bearer SENTINEL-AUTH-9f';
  const SENTINEL_TOKEN = 'kilo_SENTINEL-TOKEN-9f';
  // The pattern the task requires for credential-looking keys.
  const SENSITIVE_KEY_PATTERN =
    /token|authorization|cookie|secret|password|prompt|content|^query$/i;
  // `queryTokenCount` is a reviewed, required event property. The substring
  // "token" in its name is not a credential, so the documented query-shape key
  // is the one exemption from the pattern.
  const REVIEWED_SHAPE_KEYS = new Set(['queryTokenCount']);

  it('never leaks raw query text, authorization strings, or tokens', () => {
    const shape = queryShape(`${SENTINEL_QUERY} ${SENTINEL_AUTH} ${SENTINEL_TOKEN}`);
    // Extra fields a caller might wrongly forward: the builders construct an
    // explicit allowlist, so unknown keys are dropped.
    const leak = { query: SENTINEL_QUERY, authorization: SENTINEL_AUTH, token: SENTINEL_TOKEN };

    const events: McpAnalyticsEvent[] = [
      sessionStartedEvent({ identity, protocolVersion: '2025-06-18', clientName: 'kilo-cli' }),
      toolCalledEvent({
        identity,
        tool: 'search',
        success: true,
        errorClass: 'none',
        latencyMs: 4,
      }),
      searchPerformedEvent({
        identity,
        ...shape,
        hitCount: 1,
        empty: false,
        limit: 10,
        ...leak,
      } as SearchPerformedInput),
      callRejectedEvent({ identity, reason: 'auth_failure' }),
      oauthSignInEvent({ identity, phase: 'succeeded', clientId: 'client-1' }),
    ];

    for (const event of events) {
      const payload = buildCapturePayload(event, API_KEY);
      const json = JSON.stringify(payload);
      expect(json).not.toContain(SENTINEL_QUERY);
      expect(json).not.toContain(SENTINEL_AUTH);
      expect(json).not.toContain(SENTINEL_TOKEN);
      expect(payload.distinct_id).toBe(identity.kiloUserId);
      for (const [key, value] of Object.entries(payload.properties)) {
        if (!REVIEWED_SHAPE_KEYS.has(key)) {
          expect(key).not.toMatch(SENSITIVE_KEY_PATTERN);
        }
        if (typeof value === 'string') {
          expect(value).not.toContain('@');
        }
      }
    }
  });

  it('queryShape never returns the raw text', () => {
    const shape = queryShape(`Hello world ${SENTINEL_QUERY}`);
    const json = JSON.stringify(shape);
    expect(json).not.toContain('Hello');
    expect(json).not.toContain('world');
    expect(json).not.toContain(SENTINEL_QUERY);
  });
});

describe('queryShape', () => {
  it('returns a token count and a bucket for prose', () => {
    const shape = queryShape('Hello world secrets');
    expect(shape.queryTokenCount).toBe(3);
    expect(shape.queryCharBucket).toBe('17-64');
  });

  it('buckets by character length at the documented boundaries', () => {
    expect(queryShape('').queryCharBucket).toBe('0');
    expect(queryShape('a'.repeat(16)).queryCharBucket).toBe('1-16');
    expect(queryShape('a'.repeat(17)).queryCharBucket).toBe('17-64');
    expect(queryShape('a'.repeat(64)).queryCharBucket).toBe('17-64');
    expect(queryShape('a'.repeat(65)).queryCharBucket).toBe('65-256');
    expect(queryShape('a'.repeat(256)).queryCharBucket).toBe('65-256');
    expect(queryShape('a'.repeat(257)).queryCharBucket).toBe('257+');
  });
});

describe('classifyToolError', () => {
  it('classifies an unknown catalog path', () => {
    expect(
      classifyToolError(
        new JsonRpcFailure(-32602, 'Unknown path "nope.missing". The call tool only accepts ...', {
          path: 'nope.missing',
        })
      )
    ).toBe('unknown_path');
  });

  it('classifies a published-schema violation', () => {
    expect(
      classifyToolError(
        new JsonRpcFailure(
          -32602,
          'Input does not match the published schema for "x": (root): input is required',
          { path: 'x', violations: ['(root): input is required'] }
        )
      )
    ).toBe('schema_invalid');
  });

  it('classifies an unknown tool', () => {
    expect(
      classifyToolError(
        new JsonRpcFailure(-32602, 'Unknown tool "nope". Available tools: search, call.')
      )
    ).toBe('unknown_tool');
  });

  it('classifies a retryable upstream failure', () => {
    expect(
      classifyToolError(
        new JsonRpcFailure(-32000, 'Could not reach the Kilo API for "x". Retry the call.', {
          path: 'x',
          retryable: true,
        })
      )
    ).toBe('upstream_unreachable');
  });

  it('classifies an ambiguous mutation transport failure', () => {
    expect(
      classifyToolError(
        new JsonRpcFailure(
          -32000,
          'Could not reach the Kilo API for "x". This mutation may or may not have been applied — check the current state before retrying.',
          { path: 'x', ambiguous: true }
        )
      )
    ).toBe('upstream_unreachable_ambiguous');
  });

  it('classifies a tRPC upstream failure', () => {
    expect(
      classifyToolError(
        new JsonRpcFailure(-32000, 'Upstream Kilo request failed', {
          path: 'x',
          trpcCode: 'NOT_FOUND',
        })
      )
    ).toBe('upstream_error');
  });

  it('classifies invalid params', () => {
    expect(
      classifyToolError(new JsonRpcFailure(-32602, 'search requires a non-empty string "query".'))
    ).toBe('invalid_params');
  });

  it('classifies an internal error', () => {
    expect(
      classifyToolError(
        new JsonRpcFailure(-32000, 'The Kilo API replied to "x" without a tRPC result body.', {
          path: 'x',
        })
      )
    ).toBe('internal_error');
  });

  it('classifies a plain Error as internal_error', () => {
    expect(classifyToolError(new Error('boom'))).toBe('internal_error');
  });

  it('classifies custom Error subclasses to a bounded error class', () => {
    class SensitiveRuntimeFailureError extends Error {}
    SensitiveRuntimeFailureError.prototype.name = 'SensitiveRuntimeFailureError';
    const subclass = new SensitiveRuntimeFailureError('secret detail');
    expect(classifyToolError(subclass)).toBe('internal_error');

    const arbitraryName = new Error('secret detail');
    arbitraryName.name = 'CustomerSpecificFailure';
    expect(classifyToolError(arbitraryName)).toBe('internal_error');
  });

  it('classifies a non-error value as unknown', () => {
    expect(classifyToolError('boom')).toBe('unknown');
  });
});

type Ctx = { waitUntil(promise: Promise<unknown>): void };

function makeCtx(): { ctx: Ctx; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil: promise => {
        promises.push(promise);
      },
    },
    promises,
  };
}

const EMITS: Array<[string, (analytics: McpAnalytics) => void]> = [
  [
    'sessionStarted',
    analytics =>
      analytics.sessionStarted({ identity, protocolVersion: '2025-06-18', clientName: 'kilo-cli' }),
  ],
  [
    'toolCalled',
    analytics =>
      analytics.toolCalled({
        identity,
        tool: 'call',
        path: 'organizations.list',
        success: false,
        errorClass: 'upstream_error',
        latencyMs: 12,
      }),
  ],
  [
    'searchPerformed',
    analytics =>
      analytics.searchPerformed({
        identity,
        ...queryShape('hello world'),
        hitCount: 0,
        empty: true,
        limit: 10,
      }),
  ],
  [
    'callRejected',
    analytics =>
      analytics.callRejected({ identity, reason: 'schema_invalid', path: 'organizations.list' }),
  ],
  [
    'oauthSignIn',
    analytics =>
      analytics.oauthSignIn({ identity, phase: 'failed', clientId: 'client-1', reason: 'denied' }),
  ],
];

describe('createMcpAnalytics failure paths never throw', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };

  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  async function flush(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  it('(a) survives a synchronous fetch throw, waitUntil gets a resolving promise', async () => {
    const { ctx, promises } = makeCtx();
    const throwingFetch = (() => {
      throw new Error('sync boom');
    }) as unknown as typeof fetch;
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      ctx,
      fetchImpl: throwingFetch,
      log: () => {},
    });

    for (const [, emit] of EMITS) {
      expect(() => emit(analytics)).not.toThrow();
    }
    expect(promises).toHaveLength(EMITS.length);
    await Promise.all(promises);
    await flush();
    expect(unhandled).toEqual([]);
  });

  it('(b) survives a rejected fetch, waitUntil gets a resolving promise', async () => {
    const { ctx, promises } = makeCtx();
    const rejectingFetch = vi.fn().mockRejectedValue(new Error('rejected'));
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      ctx,
      fetchImpl: rejectingFetch as unknown as typeof fetch,
      log: () => {},
    });

    for (const [, emit] of EMITS) {
      expect(() => emit(analytics)).not.toThrow();
    }
    expect(promises).toHaveLength(EMITS.length);
    await Promise.all(promises);
    await flush();
    expect(unhandled).toEqual([]);
  });

  it('(c) survives a never-resolving fetch, waitUntil is still called', async () => {
    const { ctx, promises } = makeCtx();
    const pendingFetch = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      ctx,
      fetchImpl: pendingFetch,
      log: () => {},
    });

    for (const [, emit] of EMITS) {
      expect(() => emit(analytics)).not.toThrow();
    }
    expect(promises).toHaveLength(EMITS.length);
    await flush();
    expect(unhandled).toEqual([]);
  });

  it('(d) survives failure when there is no ExecutionContext', () => {
    const throwingFetch = (() => {
      throw new Error('sync boom');
    }) as unknown as typeof fetch;
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      fetchImpl: throwingFetch,
      log: () => {},
    });

    for (const [, emit] of EMITS) {
      expect(() => emit(analytics)).not.toThrow();
    }
  });
});

describe('createMcpAnalytics transport and gating', () => {
  it('captures only allowlisted error classes for custom Error subclasses', async () => {
    class SensitiveRuntimeFailureError extends Error {}
    SensitiveRuntimeFailureError.prototype.name = 'SensitiveRuntimeFailureError';
    const error = new SensitiveRuntimeFailureError('secret runtime detail');
    const errorClass = classifyToolError(error);

    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const { ctx, promises } = makeCtx();
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      ctx,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      log: () => {},
    });

    analytics.toolCalled({
      identity,
      tool: 'call',
      success: false,
      errorClass,
      latencyMs: 5,
    });
    await Promise.all(promises);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0] ?? [];
    const body = parseBatchBody(init);
    expect(body.batch).toHaveLength(1);
    const properties = body.batch[0]?.properties ?? {};
    expect(properties['errorClass']).toBe('internal_error');
    expect(properties['errorClass']).not.toBe('SensitiveRuntimeFailureError');
    expect(JSON.stringify(body)).not.toContain('SensitiveRuntimeFailureError');
    expect(JSON.stringify(body)).not.toContain('secret runtime detail');
  });

  it('logs the decisive line but does not fetch when the key is unset or empty', () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const log = vi.fn();
    for (const key of [undefined, '']) {
      const analytics = createMcpAnalytics({
        env: { NEXT_PUBLIC_POSTHOG_KEY: key },
        fetchImpl: fetchImpl as unknown as typeof fetch,
        log,
      });
      analytics.toolCalled({
        identity,
        tool: 'search',
        success: true,
        errorClass: 'none',
        latencyMs: 1,
      });
    }

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0]?.[0]).toMatch(/^\[kilo-mcp\] analytics kilo_mcp_tool_called /);
  });

  it('logs event and properties without the key', () => {
    const log = vi.fn();
    const { ctx } = makeCtx();
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      ctx,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      log,
    });

    analytics.callRejected({ identity, reason: 'unknown_path', path: 'nope.missing' });

    const line = String(log.mock.calls[0]?.[0] ?? '');
    expect(line).toContain('kilo_mcp_call_rejected');
    expect(line).toContain('unknown_path');
    expect(line).toContain('userId');
    expect(line).not.toContain(API_KEY);
  });

  it('posts the capture payload with a timeout and consumes the body', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const { ctx, promises } = makeCtx();
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      ctx,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      log: () => {},
    });

    analytics.searchPerformed({
      identity,
      ...queryShape('hello world'),
      hitCount: 2,
      empty: false,
      limit: 10,
    });
    await Promise.all(promises);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(POSTHOG_URL);
    expect(init).toMatchObject({ method: 'POST' });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const body = parseBatchBody(init);
    expect(body.api_key).toBe(API_KEY);
    expect(body.batch).toHaveLength(1);
    const [event] = body.batch;
    expect(event?.event).toBe('kilo_mcp_search_performed');
    expect(event?.distinct_id).toBe(identity.kiloUserId);
    expect(event?.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Number.isNaN(Date.parse(event?.timestamp ?? ''))).toBe(false);
    const properties = event?.properties ?? {};
    expect(properties['feature']).toBe('kilo-mcp');
    expect(properties['$lib']).toBe('kilo-mcp-worker');
    expect(properties['userId']).toBe(identity.kiloUserId);
    expect(properties['organizationId']).toBe(identity.organizationId);
  });

  it('batches one request scope into a single ordered PostHog batch', async () => {
    const log = vi.fn();
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const { ctx, promises } = makeCtx();
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      ctx,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      log,
    });
    const requestAnalytics = analytics.beginRequest!();
    expect(requestAnalytics.flush).toBeTypeOf('function');

    requestAnalytics.searchPerformed({
      identity,
      ...queryShape('hello world'),
      hitCount: 2,
      empty: false,
      limit: 10,
      sessionHash: '0123456789abcdef',
    });
    requestAnalytics.toolCalled({
      identity: personalIdentity,
      tool: 'search',
      success: true,
      errorClass: 'none',
      latencyMs: 7,
      sessionHash: '0123456789abcdef',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    requestAnalytics.flush!();
    await Promise.all(promises);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0] ?? [];
    const body = parseBatchBody(init);
    expect(body.api_key).toBe(API_KEY);
    expect(body.batch.map(event => event.event)).toEqual([
      'kilo_mcp_search_performed',
      'kilo_mcp_tool_called',
    ]);
    expect(body.batch[0]?.distinct_id).toBe(identity.kiloUserId);
    expect(body.batch[1]?.distinct_id).toBe(personalIdentity.kiloUserId);
    expect(body.batch[0]?.properties).toMatchObject({
      userId: identity.kiloUserId,
      organizationId: identity.organizationId,
      sessionHash: '0123456789abcdef',
    });
    expect(body.batch[1]?.properties).toMatchObject({
      userId: personalIdentity.kiloUserId,
      tool: 'search',
    });
    expect(body.batch[1]?.properties).not.toHaveProperty('organizationId');
    expect(log).toHaveBeenCalledTimes(2);
    expect(String(log.mock.calls[0]?.[0])).toContain('kilo_mcp_search_performed');
    expect(String(log.mock.calls[1]?.[0])).toContain('kilo_mcp_tool_called');
  });

  it('flushes nothing when a request scope is empty or the key gate is closed', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const { ctx, promises } = makeCtx();
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      ctx,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      log: () => {},
    });
    const emptyScope = analytics.beginRequest!();
    emptyScope.flush!();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(promises).toHaveLength(0);

    const log = vi.fn();
    const noKeyAnalytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: '' },
      ctx,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      log,
    });
    const noKeyScope = noKeyAnalytics.beginRequest!();
    noKeyScope.callRejected({ identity: null, reason: 'auth_failure' });
    noKeyScope.flush!();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).toContain('kilo_mcp_call_rejected');
  });

  it('isolates concurrent request scopes reusing one emitter and keeps standalone events immediate', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const { ctx, promises } = makeCtx();
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      ctx,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      log: () => {},
    });
    const first = analytics.beginRequest!();
    const second = analytics.beginRequest!();
    first.callRejected({ identity, reason: 'unknown_path' });
    second.callRejected({ identity: personalIdentity, reason: 'auth_failure' });
    first.toolCalled({
      identity,
      tool: 'call',
      success: false,
      errorClass: 'unknown_path',
      latencyMs: 1,
    });
    second.flush!();
    first.flush!();
    analytics.oauthSignIn({ identity: null, phase: 'failed', reason: 'invalid_token' });
    await Promise.all(promises);

    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const batches = fetchImpl.mock.calls.map(call => parseBatchBody(call[1]));
    expect(batches[0]?.batch.map(event => event.event)).toEqual(['kilo_mcp_call_rejected']);
    expect(batches[0]?.batch[0]?.properties['reason']).toBe('auth_failure');
    expect(batches[0]?.batch[0]?.distinct_id).toBe(personalIdentity.kiloUserId);
    expect(batches[1]?.batch.map(event => event.event)).toEqual([
      'kilo_mcp_call_rejected',
      'kilo_mcp_tool_called',
    ]);
    expect(batches[1]?.batch[0]?.properties['reason']).toBe('unknown_path');
    expect(batches[2]?.batch.map(event => event.event)).toEqual(['kilo_mcp_oauth_sign_in_failed']);
    expect(batches[2]?.batch[0]?.distinct_id).toBe(ANONYMOUS_DISTINCT_ID);
  });

  it('flushes each event only once and sends no second batch on repeated flush', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const { ctx, promises } = makeCtx();
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      ctx,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      log: () => {},
    });
    const scope = analytics.beginRequest!();
    scope.callRejected({ identity, reason: 'auth_failure' });
    scope.flush!();
    scope.flush!();
    await Promise.all(promises);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('createMcpAnalytics delivery failure attribution', () => {
  function failureLines(lines: string[]): string[] {
    return lines.filter(line => line.startsWith('[kilo-mcp] analytics delivery_failed '));
  }

  function parseFailureLine(line: string): Record<string, unknown> {
    return JSON.parse(line.slice('[kilo-mcp] analytics delivery_failed '.length)) as Record<
      string,
      unknown
    >;
  }

  async function emitOnce(
    fetchImpl: typeof fetch,
    log: (line: string) => void
  ): Promise<{ promises: Promise<unknown>[]; log: ReturnType<typeof vi.fn> }> {
    const { ctx, promises } = makeCtx();
    const logSpy = vi.fn(log);
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      ctx,
      fetchImpl,
      log: logSpy,
    });
    analytics.toolCalled({
      identity,
      tool: 'search',
      success: true,
      errorClass: 'none',
      latencyMs: 1,
    });
    await Promise.all(promises);
    return { promises, log: logSpy };
  }

  it('logs a bounded http_error line with the status on non-2xx responses', async () => {
    const rawBody = 'SENTINEL-RESPONSE-BODY-9f';
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(rawBody, { status: 503 })) as unknown as typeof fetch;
    const { promises, log } = await emitOnce(fetchImpl, () => {});
    expect(promises).toHaveLength(1);

    const lines = log.mock.calls.map(call => String(call[0]));
    const failures = failureLines(lines);
    expect(failures).toHaveLength(1);
    expect(parseFailureLine(failures[0] ?? '')).toEqual({
      event: 'kilo_mcp_tool_called',
      reason: 'http_error',
      status: 503,
    });
    const failure = failures[0] ?? '';
    expect(failure).not.toContain(API_KEY);
    expect(failure).not.toContain(rawBody);
    expect(failure).not.toContain(identity.kiloUserId);
    expect(failure).not.toContain('SENTINEL');
  });

  it('logs a timeout reason for TimeoutError aborts without raw message text', async () => {
    const rawMessage = 'SENTINEL-TIMEOUT-RAW-9f';
    const fetchImpl = vi
      .fn()
      .mockRejectedValue(new DOMException(rawMessage, 'TimeoutError')) as unknown as typeof fetch;
    const { log } = await emitOnce(fetchImpl, () => {});

    const failures = failureLines(log.mock.calls.map(call => String(call[0])));
    expect(failures).toHaveLength(1);
    expect(parseFailureLine(failures[0] ?? '')).toEqual({
      event: 'kilo_mcp_tool_called',
      reason: 'timeout',
    });
    expect(failures[0]).not.toContain(rawMessage);
    expect(failures[0]).not.toContain(API_KEY);
  });

  it('logs a network_error reason for transport rejections without raw message text', async () => {
    const rawMessage = `SENTINEL-REJECTION-RAW-9f ${API_KEY}`;
    const fetchImpl = vi.fn().mockRejectedValue(new Error(rawMessage)) as unknown as typeof fetch;
    const { log } = await emitOnce(fetchImpl, () => {});

    const failures = failureLines(log.mock.calls.map(call => String(call[0])));
    expect(failures).toHaveLength(1);
    expect(parseFailureLine(failures[0] ?? '')).toEqual({
      event: 'kilo_mcp_tool_called',
      reason: 'network_error',
    });
    expect(failures[0]).not.toContain('SENTINEL');
    expect(failures[0]).not.toContain(API_KEY);
  });

  it('emits no delivery_failed line for a successful 2xx capture', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response('{}', { status: 200 })) as unknown as typeof fetch;
    const { log } = await emitOnce(fetchImpl, () => {});

    const lines = log.mock.calls.map(call => String(call[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[kilo-mcp\] analytics kilo_mcp_tool_called /);
    expect(failureLines(lines)).toEqual([]);
  });

  it('attributes a failed batch to every event name without leaking payload secrets', async () => {
    const rawBody = 'SENTINEL-BATCH-RESPONSE-9f';
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(rawBody, { status: 502 })) as unknown as typeof fetch;
    const { ctx, promises } = makeCtx();
    const logSpy = vi.fn();
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      ctx,
      fetchImpl,
      log: logSpy,
    });
    const scope = analytics.beginRequest!();
    scope.searchPerformed({
      identity,
      ...queryShape('hello world'),
      hitCount: 1,
      empty: false,
      limit: 10,
    });
    scope.toolCalled({
      identity,
      tool: 'search',
      success: true,
      errorClass: 'none',
      latencyMs: 2,
    });
    scope.flush!();
    await Promise.all(promises);

    const failures = failureLines(logSpy.mock.calls.map(call => String(call[0])));
    expect(failures.map(line => parseFailureLine(line))).toEqual([
      { event: 'kilo_mcp_search_performed', reason: 'http_error', status: 502 },
      { event: 'kilo_mcp_tool_called', reason: 'http_error', status: 502 },
    ]);
    for (const line of failures) {
      expect(line).not.toContain(API_KEY);
      expect(line).not.toContain(rawBody);
      expect(line).not.toContain(identity.kiloUserId);
      expect(line).not.toContain('SENTINEL');
    }
  });

  it('survives a throwing log sink on delivery failure and still resolves', async () => {
    const { ctx, promises } = makeCtx();
    const rejectingFetch = vi
      .fn()
      .mockRejectedValue(new Error('rejected')) as unknown as typeof fetch;
    const log = vi.fn((line: string) => {
      if (line.startsWith('[kilo-mcp] analytics delivery_failed ')) {
        throw new Error('log sink failed');
      }
    });
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: API_KEY },
      ctx,
      fetchImpl: rejectingFetch,
      log,
    });

    expect(() =>
      analytics.toolCalled({
        identity,
        tool: 'search',
        success: true,
        errorClass: 'none',
        latencyMs: 1,
      })
    ).not.toThrow();
    expect(promises).toHaveLength(1);
    await expect(promises[0]).resolves.toBeUndefined();
  });
});

describe('diagnostic helpers: hashSessionId and extractSchemaLocationsFromError', () => {
  it('hashes non-empty session ids into a stable 16-hex string and drops blank inputs', async () => {
    expect(await hashSessionId(undefined)).toBeUndefined();
    expect(await hashSessionId(null)).toBeUndefined();
    expect(await hashSessionId('   ')).toBeUndefined();

    const raw = 'mcp-session-secret-token-42';
    const first = await hashSessionId(raw);
    const second = await hashSessionId(`  ${raw}  `);
    const other = await hashSessionId('mcp-session-other-99');

    expect(first).toBe('750531798ebccf9f');
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(first).toBe(second);
    expect(first).not.toBe(other);
    expect(first).not.toContain(raw);
    // The trimmed id is served from cache on the second call.
    expect(cryptoState.createHashCalls).toBe(2);
  });

  it('degrades to undefined instead of throwing when hashing fails and never caches the failure', async () => {
    cryptoState.failuresRemaining = 1;
    expect(hashSessionIdSync('mcp-session-1')).toBeUndefined();
    const callsAfterFailure = cryptoState.createHashCalls;
    const recovered = hashSessionIdSync('mcp-session-1');
    expect(recovered).toMatch(/^[0-9a-f]{16}$/);
    expect(cryptoState.createHashCalls).toBe(callsAfterFailure + 1);
    expect(hashSessionIdSync('mcp-session-1')).toBe(recovered);
    expect(cryptoState.createHashCalls).toBe(callsAfterFailure + 1);
  });

  it('keys the cache by a non-reversible digest instead of the raw session id', () => {
    const setSpy = vi.spyOn(Map.prototype, 'set');
    try {
      const raw = 'raw-session-secret-token';
      hashSessionIdSync(raw);
      const keys = setSpy.mock.calls.map(call => call[0]);
      expect(keys.some(key => typeof key === 'string' && key.includes(raw))).toBe(false);
      expect(keys.some(key => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key))).toBe(true);
    } finally {
      setSpy.mockRestore();
    }
  });

  it('reuses cached hashes within the TTL and expires them after the finite window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const first = hashSessionIdSync('sid-expiry');
    expect(hashSessionIdSync('sid-expiry')).toBe(first);
    expect(cryptoState.createHashCalls).toBe(1);

    vi.advanceTimersByTime(SESSION_HASH_CACHE_TTL_MS - 1);
    expect(hashSessionIdSync('sid-expiry')).toBe(first);
    expect(cryptoState.createHashCalls).toBe(1);

    vi.advanceTimersByTime(2);
    expect(hashSessionIdSync('sid-expiry')).toBe(first);
    expect(cryptoState.createHashCalls).toBe(2);
  });

  it('bounds the cache with LRU eviction and supports explicit invalidation', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    for (let index = 0; index < SESSION_HASH_CACHE_MAX_ENTRIES; index += 1) {
      hashSessionIdSync(`sid-${index}`);
    }
    expect(cryptoState.createHashCalls).toBe(SESSION_HASH_CACHE_MAX_ENTRIES);

    // Touch the oldest entry so the next insert evicts sid-1 instead.
    const touched = hashSessionIdSync('sid-0');
    expect(touched).toMatch(/^[0-9a-f]{16}$/);
    expect(cryptoState.createHashCalls).toBe(SESSION_HASH_CACHE_MAX_ENTRIES);

    hashSessionIdSync('sid-new');
    expect(cryptoState.createHashCalls).toBe(SESSION_HASH_CACHE_MAX_ENTRIES + 1);
    expect(hashSessionIdSync('sid-0')).toBe(touched);
    expect(hashSessionIdSync('sid-new')).toMatch(/^[0-9a-f]{16}$/);
    expect(cryptoState.createHashCalls).toBe(SESSION_HASH_CACHE_MAX_ENTRIES + 1);

    hashSessionIdSync('sid-1');
    expect(cryptoState.createHashCalls).toBe(SESSION_HASH_CACHE_MAX_ENTRIES + 2);

    clearSessionHashCache();
    hashSessionIdSync('sid-new');
    expect(cryptoState.createHashCalls).toBe(SESSION_HASH_CACHE_MAX_ENTRIES + 3);
  });

  it('hashes oversized identifiers without retaining them as cache keys', () => {
    const oversized = `sid-${'x'.repeat(SESSION_HASH_MAX_CACHE_KEY_LENGTH)}`;
    const first = hashSessionIdSync(oversized);
    const second = hashSessionIdSync(oversized);
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(second).toBe(first);
    expect(cryptoState.createHashCalls).toBe(2);

    const boundary = 'y'.repeat(SESSION_HASH_MAX_CACHE_KEY_LENGTH);
    hashSessionIdSync(boundary);
    hashSessionIdSync(boundary);
    expect(cryptoState.createHashCalls).toBe(3);
  });

  it('extracts only allowlisted static schema pointers and caps at five unique entries', () => {
    const error = new JsonRpcFailure(-32602, 'invalid', {
      schemaLocations: [
        '#/properties/query/type',
        '#/properties/query/type',
        '#/properties/alice@example.com',
        'not-a-pointer',
        '#/properties/a/type',
        '#/properties/b/type',
        '#/properties/c/type',
        '#/properties/d/type',
        '#/properties/e/type',
      ],
    });
    expect(extractSchemaLocationsFromError(error)).toEqual([
      '#/properties/query/type',
      '#/properties/a/type',
      '#/properties/b/type',
      '#/properties/c/type',
      '#/properties/d/type',
    ]);
    expect(extractSchemaLocationsFromError(new Error('plain'))).toBeUndefined();
  });

  it('sanitizes schemaLocations inside toolCalledEvent and callRejectedEvent', () => {
    const toolPayload = buildCapturePayload(
      toolCalledEvent({
        identity,
        tool: 'call',
        path: 'teams.create',
        success: false,
        errorClass: 'schema_invalid',
        latencyMs: 5,
        schemaLocations: ['#/properties/name/minLength', '#/bad email@x.com'],
        sessionHash: '0123456789abcdef',
      }),
      API_KEY
    );
    expect(toolPayload.properties['schemaLocations']).toEqual(['#/properties/name/minLength']);
    expect(toolPayload.properties['sessionHash']).toBe('0123456789abcdef');

    const rejectedPayload = buildCapturePayload(
      callRejectedEvent({
        identity,
        reason: 'schema_invalid',
        path: 'teams.create',
        schemaLocations: ['#/bad space'],
      }),
      API_KEY
    );
    expect(rejectedPayload.properties['schemaLocations']).toBeUndefined();
  });
});
