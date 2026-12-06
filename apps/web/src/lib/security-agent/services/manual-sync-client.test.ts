import { TRPCError } from '@trpc/server';
import type * as StsTokens from '@kilocode/web-shared/lib/sts-service-tokens';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import type * as Client from './manual-sync-client';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  // Loopback: outside confirmed production the always-STS sender mints only for a loopback
  // Worker (and refuses a remote origin instead of sending the shared secret).
  SECURITY_SYNC_WORKER_URL: 'http://localhost:8795',
}));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsCallerToken: jest.fn(),
  stsTokenFailure: () => ({ errorName: 'FixtureMintFailure' }),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

let submitManualSecuritySync: typeof Client.submitManualSecuritySync;

const deploymentEnv = ['VERCEL_ENV', 'VERCEL_TARGET_ENV'] as const;
const savedDeploymentEnv = Object.fromEntries(
  deploymentEnv.map(name => [name, process.env[name]])
);

beforeAll(async () => {
  // `resolveServiceSenderAuth` reads the runtime once, when the module loads; only the local
  // development pair (no Vercel deployment) selects the loopback STS issuer.
  for (const name of deploymentEnv) delete process.env[name];
  ({ submitManualSecuritySync } = await import('./manual-sync-client'));
});

afterAll(() => {
  for (const name of deploymentEnv) {
    const value = savedDeploymentEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function mockMint() {
  return jest.mocked(
    jest.requireMock<typeof StsTokens>('@kilocode/web-shared/lib/sts-service-tokens')
      .stsCallerToken
  );
}

beforeEach(() => {
  mockMint().mockReset().mockResolvedValue('test-sts-token');
});

describe('submitManualSecuritySync', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('submits actor and repository scope to the Worker and returns accepted correlation ids', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 202,
      json: () =>
        Promise.resolve({
          success: true,
          accepted: true,
          commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          runId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          messageId: 'message-123',
        }),
    });

    await expect(
      submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123', email: 'owner@example.com', name: 'Owner Example' },
        repoFullName: 'kilo/repo',
      })
    ).resolves.toEqual({
      accepted: true,
      commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      runId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      messageId: 'message-123',
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:8795/internal/manual-sync',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer test-sts-token',
        },
      })
    );
    expect(JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string)).toEqual({
      schemaVersion: 1,
      owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      actor: { id: 'user-123', email: 'owner@example.com', name: 'Owner Example' },
      repoFullName: 'kilo/repo',
    });
  });

  it('passes the stable operation key to the Worker when present', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 202,
      json: () =>
        Promise.resolve({
          success: true,
          accepted: true,
          commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          runId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          messageId: 'message-123',
        }),
    });

    await submitManualSecuritySync({
      owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      actor: { id: 'user-123' },
      origin: 'dashboard_refresh',
      operationKey: 'retry-safe-key-123',
    });

    expect(JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string)).toEqual({
      schemaVersion: 1,
      owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      actor: { id: 'user-123' },
      origin: 'dashboard_refresh',
      operationKey: 'retry-safe-key-123',
    });
  });

  it('omits the operation key from the request body when absent', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 202,
      json: () =>
        Promise.resolve({
          success: true,
          accepted: true,
          commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          runId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          messageId: 'message-123',
        }),
    });

    await submitManualSecuritySync({
      owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      actor: { id: 'user-123' },
    });

    const body = JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string);
    expect(body).not.toHaveProperty('operationKey');
  });

  it('throws a TRPCError (not a raw Error) when fetch rejects with a transport error', async () => {
    mockFetch.mockRejectedValue(new Error('network down'));

    let captured: unknown;
    await expect(
      submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      })
    ).rejects.toMatchObject({
      name: 'TRPCError',
      code: 'BAD_GATEWAY',
    });

    try {
      await submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      });
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeInstanceOf(TRPCError);
    expect((captured as TRPCError).message).not.toContain('localhost:8795');
    expect((captured as TRPCError).message).not.toContain('test-sts-token');
  });

  it('classifies a refused connection as a definitive pre-acceptance rejection', async () => {
    mockFetch.mockRejectedValue(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      })
    );

    await expect(
      submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      })
    ).rejects.toMatchObject({
      name: 'TRPCError',
      code: 'PRECONDITION_FAILED',
      message: 'Security service is unavailable',
    });
  });

  it('throws a TRPCError when the response body is not valid JSON (e.g. gateway HTML)', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 502,
      json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
    });

    let captured: unknown;
    await expect(
      submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      })
    ).rejects.toBeInstanceOf(TRPCError);

    try {
      await submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      });
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeInstanceOf(TRPCError);
    expect((captured as TRPCError).code).toBe('BAD_GATEWAY');
    expect((captured as TRPCError).message).not.toContain('localhost:8795');
    expect((captured as TRPCError).message).not.toContain('test-sts-token');
  });

  it('classifies a 5xx status as ambiguous transport (BAD_GATEWAY)', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 503,
      json: () => Promise.resolve({ error: 'boom' }),
    });

    await expect(
      submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      })
    ).rejects.toMatchObject({
      name: 'TRPCError',
      code: 'BAD_GATEWAY',
    });
  });

  it('classifies the known disabled-routing 503 as a definitive pre-acceptance rejection (PRECONDITION_FAILED)', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 503,
      json: () =>
        Promise.resolve({ success: false, error: 'Manual sync Worker routing is disabled' }),
    });

    let captured: unknown;
    try {
      await submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      });
      throw new Error('expected throw');
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeInstanceOf(TRPCError);
    expect((captured as TRPCError).code).toBe('PRECONDITION_FAILED');
    expect((captured as TRPCError).message).toContain('503');
    // The known body is matched, never echoed back into the message.
    expect((captured as TRPCError).message).not.toContain('disabled');
    expect((captured as TRPCError).message).not.toContain('localhost:8795');
    expect((captured as TRPCError).message).not.toContain('test-sts-token');
  });

  it('keeps a 503 with a non-matching body ambiguous transport (BAD_GATEWAY)', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 503,
      json: () => Promise.resolve({ success: false, error: 'gateway upstream unavailable' }),
    });

    let captured: unknown;
    try {
      await submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      });
      throw new Error('expected throw');
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeInstanceOf(TRPCError);
    expect((captured as TRPCError).code).toBe('BAD_GATEWAY');
    expect((captured as TRPCError).message).toContain('503');
  });

  it('classifies a 4xx status as a definitive pre-acceptance rejection (PRECONDITION_FAILED)', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 400,
      json: () => Promise.resolve({ error: 'invalid request' }),
    });

    let captured: unknown;
    try {
      await submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      });
      throw new Error('expected throw');
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeInstanceOf(TRPCError);
    expect((captured as TRPCError).code).toBe('PRECONDITION_FAILED');
    expect((captured as TRPCError).message).toContain('400');
    expect((captured as TRPCError).message).not.toContain('invalid request');
    expect((captured as TRPCError).message).not.toContain('localhost:8795');
    expect((captured as TRPCError).message).not.toContain('test-sts-token');
  });

  it('throws a TRPCError on a non-2xx JSON error response and does not leak worker error or secret', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: () => Promise.resolve({ error: 'boom' }),
    });

    let captured: unknown;
    try {
      await submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      });
      throw new Error('expected throw');
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeInstanceOf(TRPCError);
    expect((captured as TRPCError).code).toBe('BAD_GATEWAY');
    // Generic status-bearing message; must not echo the worker error or our secret
    expect((captured as TRPCError).message).toContain('500');
    expect((captured as TRPCError).message).not.toContain('boom');
    expect((captured as TRPCError).message).not.toContain('localhost:8795');
    expect((captured as TRPCError).message).not.toContain('test-sts-token');
  });

  it('throws a TRPCError when the accepted-shape response is missing ids', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 202,
      json: () => Promise.resolve({ success: true }),
    });

    let captured: unknown;
    try {
      await submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      });
      throw new Error('expected throw');
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeInstanceOf(TRPCError);
    expect((captured as TRPCError).code).toBe('BAD_GATEWAY');
    expect((captured as TRPCError).message).not.toContain('localhost:8795');
    expect((captured as TRPCError).message).not.toContain('test-sts-token');
  });

  it('bounds the Worker call at the shared upstream budget when it never answers', async () => {
    jest.useFakeTimers();
    try {
      // The platform errors a fetch (and its body) when the request signal
      // aborts; emulate that so the bound behaves as in production.
      mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
        const signal = init?.signal as AbortSignal;
        return new Promise<Response>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason))
        );
      });

      let settled = false;
      const outcome = submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      }).catch((error: unknown) => {
        settled = true;
        return error;
      });

      await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS - 1);
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      const error = await outcome;
      expect(error).toBeInstanceOf(TRPCError);
      expect((error as TRPCError).code).toBe('BAD_GATEWAY');
      expect((error as TRPCError).message).not.toContain('localhost:8795');
      expect((error as TRPCError).message).not.toContain('test-sts-token');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('submitManualSecuritySync env configuration', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('throws a stable PRECONDITION_FAILED TRPCError when SECURITY_SYNC_WORKER_URL is empty (not a raw Error)', async () => {
    jest.resetModules();
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
      SECURITY_SYNC_WORKER_URL: '',
    }));
    const mod = await import('./manual-sync-client');
    let captured: unknown;
    try {
      await mod.submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      });
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeDefined();
    expect((captured as { name?: string }).name).toBe('TRPCError');
    expect((captured as { code?: string }).code).toBe('PRECONDITION_FAILED');
    expect((captured as Error).message).toBe('Security service is not configured');
    expect((captured as Error).message).not.toContain('test-sts-token');
  });

  it('throws a stable PRECONDITION_FAILED TRPCError when the STS mint fails (not a raw Error)', async () => {
    jest.resetModules();
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
      SECURITY_SYNC_WORKER_URL: 'http://localhost:8795',
    }));
    mockMint().mockRejectedValue(new Error('mint denied'));
    const mod = await import('./manual-sync-client');
    let captured: unknown;
    try {
      await mod.submitManualSecuritySync({
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
      });
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeDefined();
    expect((captured as { name?: string }).name).toBe('TRPCError');
    expect((captured as { code?: string }).code).toBe('PRECONDITION_FAILED');
    expect((captured as Error).message).toBe('Security service is unavailable');
    expect((captured as Error).message).not.toContain('mint denied');
  });
});
