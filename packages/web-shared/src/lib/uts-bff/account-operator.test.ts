import {
  currentTraceContext,
  parseTraceContext,
  runWithTraceContext,
} from '../observability/trace-context';

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: async () => 'synthetic-token',
  stsServiceTokenFrom: async () => 'synthetic-token',
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  STS_URL: 'http://sts.test',
}));

jest.mock('@kilocode/web-shared/lib/sts-deployment', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/sts-deployment'
  );
  return {
    ...actual,
    stsIssuerOfDeployment: () => 'http://sts.test',
  };
});

import {
  fetchWithTraceContext,
  utsAccountOperator,
  webMirrorAccountOperator,
} from './account-operator';

const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACESTATE = 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7';
const INVALID_TRACESTATE = `bad=${'x'.repeat(512)}`;
const AUTH_SCHEME = 'Bearer';
const SERVICE_TOKEN = 'synthetic-token';
const EXPLICIT_TOKEN = 'explicit-token';
const MIRROR_SNAPSHOT = {
  mode: 'web_mirror',
  app_user_id: 'user-1',
  status: 'deleted',
  source_version: 1,
} as const;

const originalFetch = globalThis.fetch;
const envKeys = ['VERCEL', 'VERCEL_ENV', 'VERCEL_TARGET_ENV'] as const;
let savedEnv: Record<string, string | undefined>;
let fetchMock: jest.Mock;

beforeEach(() => {
  savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  fetchMock = jest.fn(async input => {
    const url = input instanceof Request ? input.url : String(input);
    const path = new URL(url).pathname;
    if (path.endsWith('/import-continuity')) return Response.json({});
    if (path.endsWith('/import')) {
      return Response.json({
        outcome: 'imported',
        account_id: 'user-1',
        source_version: 1,
      });
    }
    return Response.json({ exists: false });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function headersOf(index: number): Headers {
  const init = fetchMock.mock.calls[index]?.[1] as RequestInit | undefined;
  return new Headers(init?.headers);
}

async function sendAll(operator: typeof utsAccountOperator) {
  await operator.emailReserved('user-1', 'user@example.com');
  await operator.readImportContinuity();
  await operator.deliverAccountImport(MIRROR_SNAPSHOT);
}

describe('account operator trace propagation', () => {
  it('forwards validated traceparent and tracestate on every outbound call', async () => {
    const context = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: TRACESTATE })
    );
    await runWithTraceContext(context, () => sendAll(utsAccountOperator));

    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (let index = 0; index < 3; index += 1) {
      const headers = headersOf(index);
      expect(headers.get('authorization')).toBe(`${AUTH_SCHEME} ${SERVICE_TOKEN}`);
      expect(headers.get('content-type')).toBe('application/json');
      expect(headers.get('traceparent')).toBe(TRACEPARENT);
      expect(headers.get('tracestate')).toBe(TRACESTATE);
    }
  });

  it('forwards only traceparent when the context has no valid tracestate', async () => {
    const context = parseTraceContext(new Headers({ traceparent: TRACEPARENT }));
    await runWithTraceContext(context, async () => {
      await utsAccountOperator.readImportContinuity();
    });

    const headers = headersOf(0);
    expect(headers.get('traceparent')).toBe(TRACEPARENT);
    expect(headers.get('tracestate')).toBeNull();
    expect(headers.get('authorization')).toBe(`${AUTH_SCHEME} ${SERVICE_TOKEN}`);
  });

  it('adds no trace headers to untraced calls', async () => {
    await sendAll(utsAccountOperator);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (let index = 0; index < 3; index += 1) {
      const headers = headersOf(index);
      expect(headers.get('traceparent')).toBeNull();
      expect(headers.get('tracestate')).toBeNull();
      expect(headers.get('authorization')).toBe(`${AUTH_SCHEME} ${SERVICE_TOKEN}`);
      expect(headers.get('content-type')).toBe('application/json');
    }
  });

  it('propagates trace context through the web mirror operator', async () => {
    const context = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: TRACESTATE })
    );
    const operator = webMirrorAccountOperator();
    expect(operator).not.toBeNull();
    await runWithTraceContext(context, async () => {
      await operator?.emailReserved('user-1', 'user@example.com');
    });

    const headers = headersOf(0);
    expect(headers.get('traceparent')).toBe(TRACEPARENT);
    expect(headers.get('tracestate')).toBe(TRACESTATE);
    expect(headers.get('authorization')).toBe(`${AUTH_SCHEME} ${SERVICE_TOKEN}`);
  });

  it('sanitizes explicit trace headers while preserving credentials', async () => {
    await fetchWithTraceContext('http://example.test/import', {
      method: 'POST',
      headers: {
        Authorization: `${AUTH_SCHEME} ${EXPLICIT_TOKEN}`,
        'Content-Type': 'application/json',
        traceparent: 'malformed',
        tracestate: TRACESTATE,
      },
    });
    let headers = headersOf(0);
    expect(headers.get('authorization')).toBe(`${AUTH_SCHEME} ${EXPLICIT_TOKEN}`);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('traceparent')).toBeNull();
    expect(headers.get('tracestate')).toBeNull();

    await fetchWithTraceContext('http://example.test/import', {
      method: 'POST',
      headers: {
        Authorization: `${AUTH_SCHEME} ${EXPLICIT_TOKEN}`,
        traceparent: TRACEPARENT,
        tracestate: INVALID_TRACESTATE,
      },
    });
    headers = headersOf(1);
    expect(headers.get('traceparent')).toBe(TRACEPARENT);
    expect(headers.get('tracestate')).toBeNull();
    expect(headers.get('authorization')).toBe(`${AUTH_SCHEME} ${EXPLICIT_TOKEN}`);
  });

  it('preserves Request headers when injecting ambient trace context', async () => {
    const context = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: TRACESTATE })
    );
    const request = new Request('http://example.test/import', {
      method: 'POST',
      headers: {
        Authorization: `${AUTH_SCHEME} ${EXPLICIT_TOKEN}`,
        'Content-Type': 'application/json',
      },
    });
    await runWithTraceContext(context, () => fetchWithTraceContext(request));

    const headers = headersOf(0);
    expect(headers.get('authorization')).toBe(`${AUTH_SCHEME} ${EXPLICIT_TOKEN}`);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('traceparent')).toBe(TRACEPARENT);
    expect(headers.get('tracestate')).toBe(TRACESTATE);
  });

  it('sanitizes explicit trace headers carried by an input Request', async () => {
    const context = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: TRACESTATE })
    );
    const request = new Request('http://example.test/import', {
      method: 'POST',
      headers: {
        Authorization: `${AUTH_SCHEME} ${EXPLICIT_TOKEN}`,
        traceparent: 'malformed',
        tracestate: TRACESTATE,
      },
    });
    await runWithTraceContext(context, () => fetchWithTraceContext(request));

    const headers = headersOf(0);
    expect(headers.get('authorization')).toBe(`${AUTH_SCHEME} ${EXPLICIT_TOKEN}`);
    expect(headers.get('traceparent')).toBeNull();
    expect(headers.get('tracestate')).toBeNull();
  });

  it('isolates concurrent trace contexts and restores the outer scope after completion or throw', async () => {
    const first = parseTraceContext(new Headers({ traceparent: TRACEPARENT }));
    const secondTraceId = '5bf92f3577b34da6a3ce929d0e0e4737';
    const second = parseTraceContext(
      new Headers({ traceparent: `00-${secondTraceId}-00f067aa0ba902b7-01` })
    );
    const observed: (string | undefined)[] = [];

    await runWithTraceContext(first, async () => {
      await Promise.resolve();
      const concurrent = runWithTraceContext(second, async () => {
        await Promise.resolve();
        observed.push(currentTraceContext()?.traceId);
        await Promise.resolve();
        observed.push(currentTraceContext()?.traceId);
      });
      observed.push(currentTraceContext()?.traceId);
      await concurrent;
      observed.push(currentTraceContext()?.traceId);
    });
    expect(observed).toEqual([TRACE_ID, secondTraceId, secondTraceId, TRACE_ID]);
    expect(currentTraceContext()).toBeUndefined();

    expect(() =>
      runWithTraceContext(first, () => {
        throw new Error('synthetic failure');
      })
    ).toThrow('synthetic failure');
    expect(currentTraceContext()).toBeUndefined();
  });
});
