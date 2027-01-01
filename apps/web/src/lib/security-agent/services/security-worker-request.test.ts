import { TRPCError } from '@trpc/server';
import { STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL } from '@kilocode/sts-contracts';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import {
  isDefinitiveSecurityWorkerRejection,
  postSecurityWorkerJson,
  postSecurityWorkerRoute,
  SECURITY_SERVICE_UNAVAILABLE_MESSAGE,
  securityWorkerRejectionError,
} from './security-worker-request';
import { SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE } from '@kilocode/app-shared/security-agent';

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/sts-service-tokens'),
  stsCallerToken: jest.fn(async () => 'test-sts-token'),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

const params = {
  url: 'https://security-auto-analysis.test/internal/manual-analysis-start',
  service: 'analysis' as const,
  worker: {
    sender: { kind: 'sts' as const, environment: 'production' as const },
    variable: 'security auto-analysis sender',
    label: 'security auto-analysis worker client',
  },
  scope: STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
  body: { schemaVersion: 1 },
};

describe('postSecurityWorkerJson transport classification', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  function socketError(code: string): Error {
    return Object.assign(new Error(code), { code });
  }

  async function rejection(): Promise<TRPCError> {
    let captured: unknown;
    try {
      await postSecurityWorkerJson(params);
      throw new Error('expected throw');
    } catch (error) {
      captured = error;
    }
    expect(captured).toBeInstanceOf(TRPCError);
    return captured as TRPCError;
  }

  it('treats a refused connection as a definitive pre-acceptance rejection', async () => {
    mockFetch.mockRejectedValue(
      new TypeError('fetch failed', { cause: socketError('ECONNREFUSED') })
    );

    const error = await rejection();

    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(error.message).toBe(SECURITY_SERVICE_UNAVAILABLE_MESSAGE);
    expect(error.message).not.toContain('security-auto-analysis.test');
    expect(error.message).not.toContain('test-sts-token');
  });

  it('treats a name-resolution failure across every tried address as definitive', async () => {
    mockFetch.mockRejectedValue(
      new TypeError('fetch failed', {
        cause: new AggregateError(
          [socketError('ENOTFOUND'), socketError('EAI_AGAIN')],
          'getaddrinfo ENOTFOUND'
        ),
      })
    );

    const error = await rejection();

    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(error.message).toBe(SECURITY_SERVICE_UNAVAILABLE_MESSAGE);
  });

  it('keeps a reset after the request was delivered ambiguous', async () => {
    mockFetch.mockRejectedValue(
      new TypeError('fetch failed', { cause: socketError('ECONNRESET') })
    );

    const error = await rejection();

    expect(error.code).toBe('BAD_GATEWAY');
    expect(error.message).toContain('Try again.');
  });

  it('keeps a partially delivered attempt ambiguous', async () => {
    mockFetch.mockRejectedValue(
      new TypeError('fetch failed', {
        cause: new AggregateError(
          [socketError('ECONNREFUSED'), socketError('ECONNRESET')],
          'failed'
        ),
      })
    );

    expect((await rejection()).code).toBe('BAD_GATEWAY');
  });

  it('keeps a failure without a socket code ambiguous', async () => {
    mockFetch.mockRejectedValue(new TypeError('fetch failed', { cause: new Error('other') }));

    expect((await rejection()).code).toBe('BAD_GATEWAY');
  });
});

describe('postSecurityWorkerJson', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('keeps the budget armed while the response body is read', async () => {
    jest.useFakeTimers();
    try {
      // The platform couples the request signal to the response body: aborting
      // it errors a body that never finishes. Emulated here, as in
      // `workspace-access-token-adapter.test.ts`.
      let bodyController!: ReadableStreamDefaultController<Uint8Array>;
      const stalledBody = new ReadableStream<Uint8Array>({
        start(controller) {
          bodyController = controller;
          controller.enqueue(new TextEncoder().encode('{"success":true'));
        },
      });
      mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
        init?.signal?.addEventListener('abort', () => bodyController.error(new Error('aborted')));
        return Promise.resolve(new Response(stalledBody, { status: 202 }));
      });

      let settled = false;
      const outcome = postSecurityWorkerJson(params).catch((error: unknown) => {
        settled = true;
        return error;
      });

      await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS - 1);
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      const error = await outcome;
      expect(error).toBeInstanceOf(TRPCError);
      expect((error as TRPCError).code).toBe('BAD_GATEWAY');
      expect((error as TRPCError).message).not.toContain('security-auto-analysis.test');
      expect((error as TRPCError).message).not.toContain('test-sts-token');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('postSecurityWorkerRoute', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('throws the not-configured precondition before any fetch when the Worker URL is empty', async () => {
    const worker = {
      ...params.worker,
      url: '',
    };

    await expect(
      postSecurityWorkerRoute({ ...params, worker, path: '/internal/test' })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE,
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('posts to the Worker URL plus the route path', async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));

    await postSecurityWorkerRoute({
      ...params,
      worker: { ...params.worker, url: 'https://security-auto-analysis.test' },
      path: '/internal/manual-analysis-start',
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://security-auto-analysis.test/internal/manual-analysis-start',
      expect.anything()
    );
  });
});

describe('securityWorkerRejectionError', () => {
  const base = {
    route: 'analysis/manual-analysis-start',
    service: 'analysis' as const,
    rejectionMessage: 'Security analysis service request was rejected',
    ambiguousMessage: 'Security analysis Worker request failed with 500. Try again.',
    mapAuthRejectionToNotConfigured: true,
    logRejection: true,
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps an ambiguous 5xx as BAD_GATEWAY with the exact retry sentence', () => {
    const error = securityWorkerRejectionError({ ...base, status: 500, body: { error: 'boom' } });

    expect(error.code).toBe('BAD_GATEWAY');
    expect(error.message).toBe(base.ambiguousMessage);
  });

  it('maps a 401 to the not-configured precondition and logs the capped body note', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const notes = 'internal secret mismatch '.repeat(20);

    const error = securityWorkerRejectionError({
      ...base,
      status: 401,
      body: { error: notes },
    });

    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(error.message).toBe(SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE);
    expect(errorSpy).toHaveBeenCalledWith('Security analysis Worker rejected the request', {
      route: base.route,
      status: 401,
      notes: notes.slice(0, 200),
    });
  });

  it('keeps a sync-shaped definitive rejection unlogged and unmapped', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const message = 'Security sync service request failed (status 503).';

    const error = securityWorkerRejectionError({
      route: '/internal/sync',
      service: 'sync',
      status: 503,
      body: { success: false, error: 'Sync Worker routing is disabled' },
      disabledRoutingError: 'Sync Worker routing is disabled',
      requireSuccessFalse: true,
      rejectionMessage: message,
      ambiguousMessage: `${message} Try again.`,
    });

    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(error.message).toBe(message);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('isDefinitiveSecurityWorkerRejection', () => {
  const disabledRoutingError = 'Sync Worker routing is disabled';

  it('treats any 4xx as a definitive rejection', () => {
    expect(
      isDefinitiveSecurityWorkerRejection({ status: 400, body: { error: 'bad request' } })
    ).toBe(true);
  });

  it('treats the known disabled-routing 503 as definitive without a success requirement', () => {
    expect(
      isDefinitiveSecurityWorkerRejection({
        status: 503,
        body: { error: disabledRoutingError },
        disabledRoutingError,
      })
    ).toBe(true);
  });

  it('treats the disabled-routing 503 with success false as definitive when required', () => {
    expect(
      isDefinitiveSecurityWorkerRejection({
        status: 503,
        body: { success: false, error: disabledRoutingError },
        disabledRoutingError,
        requireSuccessFalse: true,
      })
    ).toBe(true);
  });

  it('keeps a disabled-routing 503 with success true ambiguous when success false is required', () => {
    expect(
      isDefinitiveSecurityWorkerRejection({
        status: 503,
        body: { success: true, error: disabledRoutingError },
        disabledRoutingError,
        requireSuccessFalse: true,
      })
    ).toBe(false);
  });

  it('keeps a disabled-routing 503 without a success field ambiguous when success false is required', () => {
    expect(
      isDefinitiveSecurityWorkerRejection({
        status: 503,
        body: { error: disabledRoutingError },
        disabledRoutingError,
        requireSuccessFalse: true,
      })
    ).toBe(false);
  });

  it('keeps a 503 with a non-matching error body ambiguous', () => {
    expect(
      isDefinitiveSecurityWorkerRejection({
        status: 503,
        body: { error: 'some other error' },
        disabledRoutingError,
      })
    ).toBe(false);
  });

  it('keeps a 500 ambiguous even with the matching disabled-routing body', () => {
    expect(
      isDefinitiveSecurityWorkerRejection({
        status: 500,
        body: { error: disabledRoutingError },
        disabledRoutingError,
      })
    ).toBe(false);
  });

  it('keeps every 5xx ambiguous without a named disabled-routing error', () => {
    expect(
      isDefinitiveSecurityWorkerRejection({
        status: 503,
        body: { success: false, error: disabledRoutingError },
      })
    ).toBe(false);
  });

  it('keeps a named disabled-routing 503 with a non-object body ambiguous', () => {
    expect(
      isDefinitiveSecurityWorkerRejection({
        status: 503,
        body: null,
        disabledRoutingError,
      })
    ).toBe(false);
    expect(
      isDefinitiveSecurityWorkerRejection({
        status: 503,
        body: 'text',
        disabledRoutingError,
      })
    ).toBe(false);
  });

  it('treats a 4xx with a named disabled-routing error as definitive', () => {
    expect(
      isDefinitiveSecurityWorkerRejection({
        status: 404,
        body: { error: 'not found' },
        disabledRoutingError,
      })
    ).toBe(true);
  });
});
