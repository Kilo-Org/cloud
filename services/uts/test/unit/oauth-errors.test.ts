import { UTS_ENDPOINTS, UTS_GRANTS_LIVE_PATH } from '@kilocode/uts-contracts';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError } from '../../src/db/client';
import type { Env, UtsConfig } from '../../src/env';
import type { handleRequest as handleRequestFn, MintOptions } from '../../src/http';
import { classifyFailure, failureResponse } from '../../src/oauth/errors';
import { parseTraceContext, runWithTraceContext } from '../../src/trace';

const routeState = vi.hoisted(() => ({
  grantsLive: null as null | ((request: Request) => Promise<Response>),
}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
}));

vi.mock('../../src/grants/live', () => ({
  handleGrantsLiveRequest: (request: Request) =>
    routeState.grantsLive?.(request) ?? Promise.resolve(new Response(null, { status: 500 })),
  identityStoreGrantsLive: () => async () => {
    throw new Error('unexpected grants live read');
  },
}));

let handleRequest: typeof handleRequestFn;

beforeAll(async () => {
  ({ handleRequest } = await import('../../src/http'));
});

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'example.test', origins: ['https://example.test'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const traceEnv = {
  UTS_ENVIRONMENT: 'production',
  DO_JURISDICTION: 'eu',
  PAT_LOOKUP_CONNECTIONS: '32',
  WEBAUTHN_RP_ID: 'example.test',
  WEBAUTHN_ORIGINS: 'https://example.test',
} as unknown as Env;

const executionContext = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
} as unknown as ExecutionContext;

const mintOptions: MintOptions = {
  authorizationHandoff: null,
  signer: null,
  scopes: () => null,
  recordingMailer: null,
  serviceTokens: async () => ({ status: 'missing' }),
  botTokenCallers: async () => ({ status: 'missing' }),
  runtimeDelegationCallers: async () => ({ status: 'missing' }),
  metadataFetcher: async () => {
    throw new Error('unexpected metadata fetch');
  },
  stsCallers: null,
};

const TRACE_A = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_B = '00-11111111111111111111111111111111-2222222222222222-01';
const TRACE_ID_A = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACE_ID_B = '11111111111111111111111111111111';
const STATE_A = 'vendor=alpha';
const STATE_B = 'vendor=beta';

function storeFailure(failure: 'retryable' | 'permanent' = 'retryable'): IdentityStoreError {
  return new IdentityStoreError(failure, {
    sqlState: failure === 'retryable' ? '08006' : '23505',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

function captureErrorLogs(): { logs: Record<string, unknown>[]; raw: string[] } {
  const logs: Record<string, unknown>[] = [];
  const raw: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg !== 'string') continue;
      raw.push(arg);
      logs.push(JSON.parse(arg) as Record<string, unknown>);
    }
  });
  return { logs, raw };
}

function dispatch(headers: Record<string, string>): Promise<Response> {
  return handleRequest(
    new Request(`${config.endpoints.issuer}${UTS_GRANTS_LIVE_PATH}`, {
      method: 'POST',
      headers,
      body: '{}',
    }),
    traceEnv,
    executionContext,
    mintOptions
  );
}

afterEach(() => {
  routeState.grantsLive = null;
  vi.restoreAllMocks();
});

describe('oauth error classification trace correlation', () => {
  it('includes traceId in store_failed logs for a traced request', () => {
    const { logs, raw } = captureErrorLogs();
    const context = parseTraceContext(new Headers({ traceparent: TRACE_A, tracestate: STATE_A }));
    const response = runWithTraceContext(context, () =>
      failureResponse(storeFailure('retryable'), 'token')
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('2');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: 'uts.oauth.store_failed',
      endpoint: 'token',
      failure: 'retryable',
      sqlState: '08006',
      traceId: TRACE_ID_A,
    });
    expect(raw[0]).not.toContain(TRACE_A);
    expect(raw[0]).not.toContain(STATE_A);
    expect(raw[0]).not.toContain('identity store retryable failure');
  });

  it('includes traceId in failed logs for a traced request', async () => {
    const { logs, raw } = captureErrorLogs();
    const context = parseTraceContext(new Headers({ traceparent: TRACE_A, tracestate: STATE_A }));
    const response = runWithTraceContext(context, () =>
      failureResponse(new Error('sensitive internal detail'), 'par')
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'server_error' });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: 'uts.oauth.failed',
      endpoint: 'par',
      error: 'Error',
      traceId: TRACE_ID_A,
    });
    expect(raw[0]).not.toContain('sensitive internal detail');
    expect(raw[0]).not.toContain(TRACE_A);
    expect(raw[0]).not.toContain(STATE_A);
  });

  it('omits traceId when untraced', () => {
    const { logs } = captureErrorLogs();
    expect(classifyFailure(storeFailure('permanent'), 'revoke')).toBe('permanent');
    expect(classifyFailure(new Error('boom'), 'revoke')).toBe('permanent');
    expect(logs).toHaveLength(2);
    for (const log of logs) expect('traceId' in log).toBe(false);
  });

  it('omits traceId when traceparent is malformed', () => {
    const { logs } = captureErrorLogs();
    const context = parseTraceContext(
      new Headers({ traceparent: 'not-a-traceparent', tracestate: STATE_A })
    );
    expect(context).toBeUndefined();
    runWithTraceContext(context, () => classifyFailure(storeFailure(), 'introspect'));
    expect(logs).toHaveLength(1);
    expect('traceId' in logs[0]!).toBe(false);
  });

  it('correlates handleRequest errors for traced, untraced and malformed traceparent requests', async () => {
    const { logs } = captureErrorLogs();
    routeState.grantsLive = async () => failureResponse(storeFailure('retryable'), 'grants_live');

    const traced = await dispatch({ traceparent: TRACE_A, tracestate: STATE_A });
    expect(traced.status).toBe(503);
    expect(traced.headers.get('retry-after')).toBe('2');
    expect(logs[0]).toMatchObject({
      event: 'uts.oauth.store_failed',
      traceId: TRACE_ID_A,
    });

    await dispatch({ traceparent: 'not-a-traceparent', tracestate: STATE_A });
    expect(logs[1]!.event).toBe('uts.oauth.store_failed');
    expect('traceId' in logs[1]!).toBe(false);
  });

  it('isolates concurrent handleRequest trace contexts across async boundaries', async () => {
    const { logs } = captureErrorLogs();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => {
      release = resolve;
    });
    routeState.grantsLive = async request => {
      const marker = request.headers.get('x-test-marker');
      await barrier;
      if (marker === 'a') {
        return failureResponse(storeFailure('retryable'), 'grants_live_a');
      }
      return failureResponse(new Error('sensitive detail b'), 'grants_live_b');
    };
    const pending = [
      dispatch({
        traceparent: TRACE_A,
        tracestate: STATE_A,
        'x-test-marker': 'a',
      }),
      dispatch({
        traceparent: TRACE_B,
        tracestate: STATE_B,
        'x-test-marker': 'b',
      }),
    ];
    release();
    const [responseA, responseB] = await Promise.all(pending);
    expect(responseA.status).toBe(503);
    expect(responseB.status).toBe(500);
    expect(logs).toHaveLength(2);
    const byEndpoint = new Map(logs.map(log => [log.endpoint, log]));
    expect(byEndpoint.get('grants_live_a')).toMatchObject({
      event: 'uts.oauth.store_failed',
      traceId: TRACE_ID_A,
    });
    expect(byEndpoint.get('grants_live_b')).toMatchObject({
      event: 'uts.oauth.failed',
      error: 'Error',
      traceId: TRACE_ID_B,
    });
  });
});
