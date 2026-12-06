import { TRPCError } from '@trpc/server';
import type * as StsTokens from '@kilocode/web-shared/lib/sts-service-tokens';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import type * as Client from './manual-remediation-client';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  // Loopback: outside confirmed production the always-STS sender mints only for a loopback
  // Worker (and refuses a remote origin instead of sending the shared secret).
  SECURITY_AUTO_ANALYSIS_WORKER_URL: 'http://localhost:8794',
}));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsCallerToken: jest.fn(),
  stsTokenFailure: () => ({ errorName: 'FixtureMintFailure' }),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

let submitApplyAutoRemediation: typeof Client.submitApplyAutoRemediation;
let submitManualRemediationStart: typeof Client.submitManualRemediationStart;
let submitRemediationCancellation: typeof Client.submitRemediationCancellation;

const deploymentEnv = ['VERCEL_ENV', 'VERCEL_TARGET_ENV'] as const;
const savedDeploymentEnv = Object.fromEntries(
  deploymentEnv.map(name => [name, process.env[name]])
);

beforeAll(async () => {
  // `resolveServiceSenderAuth` reads the runtime once, when the module loads; only the local
  // development pair (no Vercel deployment) selects the loopback STS issuer.
  for (const name of deploymentEnv) delete process.env[name];
  ({
    submitApplyAutoRemediation,
    submitManualRemediationStart,
    submitRemediationCancellation,
  } = await import('./manual-remediation-client'));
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

describe('submitManualRemediationStart', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('returns queued attempt correlation for accepted admission', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 202,
      json: () =>
        Promise.resolve({
          success: true,
          accepted: true,
          admitted: true,
          remediationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          attemptId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          attemptNumber: 1,
        }),
    });

    await expect(
      submitManualRemediationStart({
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        owner: { userId: 'user-123' },
        actorUserId: 'user-123',
      })
    ).resolves.toEqual({
      queued: true,
      remediationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      attemptId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      attemptNumber: 1,
    });
  });

  it('returns a typed policy rejection for analysis_required', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 409,
      json: () =>
        Promise.resolve({
          success: false,
          accepted: false,
          admitted: false,
          reason: 'analysis_required',
        }),
    });

    await expect(
      submitManualRemediationStart({
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        owner: { userId: 'user-123' },
        actorUserId: 'user-123',
      })
    ).resolves.toEqual({ queued: false, reason: 'analysis_required' });
  });

  it('returns a typed not-found rejection when the finding disappears', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 404,
      json: () =>
        Promise.resolve({
          success: false,
          accepted: false,
          admitted: false,
          reason: 'finding_not_found',
        }),
    });

    await expect(
      submitManualRemediationStart({
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        owner: { userId: 'user-123' },
        actorUserId: 'user-123',
      })
    ).resolves.toEqual({ queued: false, reason: 'finding_not_found' });
  });

  it('classifies a non-JSON gateway response as ambiguous transport, not a SyntaxError', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 502,
      json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON at position 0')),
    });

    let captured: unknown;
    try {
      await submitManualRemediationStart({
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        owner: { userId: 'user-123' },
        actorUserId: 'user-123',
      });
      throw new Error('expected a rejection');
    } catch (error) {
      captured = error;
    }
    expect(captured).toBeInstanceOf(TRPCError);
    expect((captured as TRPCError).code).toBe('BAD_GATEWAY');
    expect((captured as TRPCError).message).not.toContain('<');
  });
});

describe('remediation Worker call sites', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  const callSites = [
    {
      name: 'remediation start',
      submit: () =>
        submitManualRemediationStart({
          findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          owner: { userId: 'user-123' },
          actorUserId: 'user-123',
        }),
    },
    {
      name: 'remediation cancellation',
      submit: () =>
        submitRemediationCancellation({
          attemptId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          owner: { userId: 'user-123' },
          actorUserId: 'user-123',
        }),
    },
    {
      name: 'apply auto-remediation',
      submit: () =>
        submitApplyAutoRemediation({
          commandId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
          owner: { userId: 'user-123' },
          actorUserId: 'user-123',
        }),
    },
  ];

  it.each(callSites)(
    'bounds $name at the shared upstream budget and stays retryable',
    async ({ submit }) => {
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
        const outcome = submit().catch((error: unknown) => {
          settled = true;
          return error;
        });

        await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS - 1);
        expect(settled).toBe(false);

        await jest.advanceTimersByTimeAsync(1);
        const error = await outcome;
        expect(error).toBeInstanceOf(TRPCError);
        expect((error as TRPCError).code).toBe('BAD_GATEWAY');
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it.each(callSites)(
    'classifies a Worker 5xx on $name as ambiguous transport',
    async ({ submit }) => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ error: 'internal error' }),
      });

      await expect(submit()).rejects.toMatchObject({ name: 'TRPCError', code: 'BAD_GATEWAY' });
    }
  );

  it.each(callSites)('keeps a 4xx on $name definitive', async ({ submit }) => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 400,
      json: () => Promise.resolve({ error: 'Invalid request' }),
    });
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

    const error: TRPCError = await submit().then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as TRPCError
    );
    expect(error).toBeInstanceOf(TRPCError);
    expect(error.code).toBe('PRECONDITION_FAILED');
    // The stable rejection sentence is dropped verbatim: the Worker's raw
    // error text never reaches the device.
    expect(error.message).toBe('Security remediation service request was rejected');
    expect(error.message).not.toContain('Invalid request');
    // The status and a bounded body note stay server-side, so a credential
    // mismatch (401) is separable from a policy rejection (409) in the logs.
    expect(logged).toHaveBeenCalledWith(
      'Security remediation Worker rejected the request',
      expect.objectContaining({ status: 400, notes: expect.stringContaining('Invalid request') })
    );
    logged.mockRestore();
  });

  it.each(callSites)(
    'maps a Worker 401 on $name onto the not-configured sentence',
    async ({ submit }) => {
      // A 401/403 is the Worker rejecting the server's own credentials: the
      // same deployment misconfiguration as an unset URL or secret, so the
      // device gets the service-not-configured copy, not the rejection line.
      mockFetch.mockResolvedValue({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: 'Unauthorized' }),
      });
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

      const error: TRPCError = await submit().then(
        () => {
          throw new Error('expected a rejection');
        },
        (e: unknown) => e as TRPCError
      );
      expect(error).toBeInstanceOf(TRPCError);
      expect(error.code).toBe('PRECONDITION_FAILED');
      expect(error.message).toBe('Security service is not configured');
      expect(error.message).not.toContain('Unauthorized');
      expect(logged).toHaveBeenCalledWith(
        'Security remediation Worker rejected the request',
        expect.objectContaining({ status: 401, notes: expect.stringContaining('Unauthorized') })
      );
      logged.mockRestore();
    }
  );
});

describe('remediation Worker call sites env configuration', () => {
  const capturedConfigError = async (
    submit: () => Promise<unknown>
  ): Promise<{ name?: string; code?: string; message: string }> => {
    let captured: unknown;
    try {
      await submit();
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeDefined();
    return captured as { name?: string; code?: string; message: string };
  };

  it('throws a stable PRECONDITION_FAILED TRPCError when SECURITY_AUTO_ANALYSIS_WORKER_URL is empty (not a raw Error)', async () => {
    jest.resetModules();
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
      SECURITY_AUTO_ANALYSIS_WORKER_URL: '',
    }));
    const mod = await import('./manual-remediation-client');
    const captured = await capturedConfigError(() =>
      mod.submitManualRemediationStart({
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actorUserId: 'user-123',
      })
    );
    expect(captured.name).toBe('TRPCError');
    expect(captured.code).toBe('PRECONDITION_FAILED');
    expect(captured.message).toBe('Security service is not configured');
    expect(captured.message).not.toContain('test-internal-secret');

    const applyCaptured = await capturedConfigError(() =>
      mod.submitApplyAutoRemediation({
        commandId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actorUserId: 'user-123',
      })
    );
    expect(applyCaptured.name).toBe('TRPCError');
    expect(applyCaptured.code).toBe('PRECONDITION_FAILED');
    expect(applyCaptured.message).toBe('Security service is not configured');

    const cancelCaptured = await capturedConfigError(() =>
      mod.submitRemediationCancellation({
        attemptId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actorUserId: 'user-123',
      })
    );
    expect(cancelCaptured.name).toBe('TRPCError');
    expect(cancelCaptured.code).toBe('PRECONDITION_FAILED');
    expect(cancelCaptured.message).toBe('Security service is not configured');
  });

  it('throws a stable PRECONDITION_FAILED TRPCError when the STS mint fails (not a raw Error)', async () => {
    jest.resetModules();
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
      SECURITY_AUTO_ANALYSIS_WORKER_URL: 'http://localhost:8794',
    }));
    mockMint().mockRejectedValue(new Error('mint denied'));
    const mod = await import('./manual-remediation-client');
    const captured = await capturedConfigError(() =>
      mod.submitManualRemediationStart({
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actorUserId: 'user-123',
      })
    );
    expect(captured.name).toBe('TRPCError');
    expect(captured.code).toBe('PRECONDITION_FAILED');
    expect(captured.message).toBe('Security service is unavailable');
    expect(captured.message).not.toContain('mint denied');

    const applyCaptured = await capturedConfigError(() =>
      mod.submitApplyAutoRemediation({
        commandId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actorUserId: 'user-123',
      })
    );
    expect(applyCaptured.name).toBe('TRPCError');
    expect(applyCaptured.code).toBe('PRECONDITION_FAILED');
    expect(applyCaptured.message).toBe('Security service is unavailable');

    const cancelCaptured = await capturedConfigError(() =>
      mod.submitRemediationCancellation({
        attemptId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actorUserId: 'user-123',
      })
    );
    expect(cancelCaptured.name).toBe('TRPCError');
    expect(cancelCaptured.code).toBe('PRECONDITION_FAILED');
    expect(cancelCaptured.message).toBe('Security service is unavailable');
  });
});
