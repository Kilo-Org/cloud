import { parseTraceContext } from '@kilocode/ai-gateway-secure-proxy-contracts';
import { captureException } from '@sentry/nextjs';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { Provider } from './types';
import { UPSTREAM_DURATION_BUDGET_MS, upstreamRequest } from './upstream-request';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/utils.server') as Record<string, unknown>),
  errorExceptInTest: jest.fn(),
}));

const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACESTATE = 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7';

const provider: Provider = {
  type: 'direct-byok',
  apiUrl: 'https://llm.example.com/v1',
  apiUrlOverrides: {},
  disableUrlSuffix: false,
  apiKey: 'upstream-secret-key',
  apiKeyHeader: null,
  supportedChatApis: ['chat_completions'],
  responseTransforms: null,
  transformRequest: async () => {},
};

const originalFetch = global.fetch;

function send(traceContext?: ReturnType<typeof parseTraceContext>) {
  return upstreamRequest({
    search: '',
    method: 'POST',
    request: {
      kind: 'chat_completions',
      body: { model: 'upstream-model', messages: [{ role: 'user', content: 'hi' }] },
    },
    extraHeaders: {},
    provider,
    ...(traceContext ? { traceContext } : {}),
    reasoningEffort: null,
    durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
  });
}

function mockFetch(response: Response = new Response('{}')) {
  const fetchMock = jest.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response);
  global.fetch = fetchMock;
  return fetchMock;
}

describe('upstreamRequest W3C trace context propagation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('forwards valid traceparent and tracestate headers to the upstream', async () => {
    const fetchMock = mockFetch();
    const traceContext = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: TRACESTATE })
    );

    const result = await send(traceContext);

    expect(result.type).toBe('success');
    const [, init] = fetchMock.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(headers.get('traceparent')).toBe(TRACEPARENT);
    expect(headers.get('tracestate')).toBe(TRACESTATE);
    expect(headers.get('authorization')).toBe('Bearer upstream-secret-key');
  });

  it('keeps a valid traceparent when only tracestate is malformed', async () => {
    const fetchMock = mockFetch();
    const traceContext = parseTraceContext({
      get: (name: string) =>
        name === 'traceparent'
          ? TRACEPARENT
          : name === 'tracestate'
            ? 'evil=1\r\nX-Injected: yes'
            : null,
    });

    await send(traceContext);

    const [, init] = fetchMock.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(headers.get('traceparent')).toBe(TRACEPARENT);
    expect(headers.get('tracestate')).toBeNull();
  });

  const invalidHeaderCases: [string, Record<string, string>][] = [
    ['no trace headers', {}],
    ['a version ff traceparent', { traceparent: `ff-${TRACE_ID}-00f067aa0ba902b7-01` }],
    ['an all-zero trace id', { traceparent: `00-${'0'.repeat(32)}-00f067aa0ba902b7-01` }],
    ['an all-zero parent id', { traceparent: `00-${TRACE_ID}-${'0'.repeat(16)}-01` }],
    ['a malformed traceparent', { traceparent: 'not-a-traceparent' }],
  ];
  it.each(invalidHeaderCases)('adds no trace headers for %s', async (_description, values) => {
    const fetchMock = mockFetch();
    const traceContext = parseTraceContext(new Headers(values));

    await send(traceContext);

    const [, init] = fetchMock.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(headers.get('traceparent')).toBeNull();
    expect(headers.get('tracestate')).toBeNull();
  });

  it('adds only the trace id to upstream failure logs and Sentry metadata', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    global.fetch = jest.fn(async () => {
      throw new TypeError('fetch failed', { cause });
    });
    const traceContext = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: TRACESTATE })
    );

    const result = await send(traceContext);

    expect(result.type).toBe('error');
    expect(errorExceptInTest).toHaveBeenCalledWith(
      'AI gateway upstream fetch failed',
      expect.objectContaining({ traceId: TRACE_ID })
    );
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        extra: expect.objectContaining({ traceId: TRACE_ID }),
      })
    );
    const logged = JSON.stringify([
      jest.mocked(errorExceptInTest).mock.calls,
      jest.mocked(captureException).mock.calls,
    ]);
    expect(logged).not.toContain('upstream-secret-key');
    expect(logged).not.toContain(TRACESTATE);
  });
});
