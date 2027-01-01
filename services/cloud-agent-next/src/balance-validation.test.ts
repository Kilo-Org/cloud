import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import { verifyKiloTokenForPolicy } from '@kilocode/worker-utils/kilo-token-policy';
import {
  issueRuntimeProxyAttestation,
  RUNTIME_PROXY_ATTESTATION_HEADER,
  verifyRuntimeProxyAttestation,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import type * as RuntimeProxyAttestationModule from '@kilocode/worker-utils/runtime-proxy-attestation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BALANCE_VALIDATION_TIMEOUT_MS,
  validateBalanceOnly,
  extractProcedureName,
  extractProcedureNames,
  extractBalanceRequestScope,
  readTrpcCalls,
  extractOrgIdFromUrl,
  BALANCE_REQUIRED_MUTATIONS,
} from './balance-validation.js';
import type { Env } from './types.js';
import { TRPC_MAX_BODY_BYTES } from './constants.js';

vi.mock('@kilocode/worker-utils/runtime-proxy-attestation', async importOriginal => {
  const actual = await importOriginal<typeof RuntimeProxyAttestationModule>();
  return {
    ...actual,
    issueRuntimeProxyAttestation: vi.fn(actual.issueRuntimeProxyAttestation),
  };
});

describe('balance-validation', () => {
  const originalFetch = global.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  const mockEnv = {
    NEXTAUTH_SECRET: 'test-secret',
    KILOCODE_BACKEND_BASE_URL: 'https://app.kilo.ai',
    Sandbox: {},
    CLOUD_AGENT_SESSION: {},
  } as unknown as Env;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    void promise.catch(() => {});
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    global.fetch = originalFetch;
  });

  function captureLogs() {
    const records: Record<string, unknown>[] = [];
    const capture = (...args: unknown[]) => {
      const first = args[0];
      if (first && typeof first === 'object') {
        records.push(first as Record<string, unknown>);
        return;
      }
      if (typeof first !== 'string') return;
      try {
        const parsed = JSON.parse(first);
        if (parsed && typeof parsed === 'object') records.push(parsed as Record<string, unknown>);
      } catch {
        // Ignore non-JSON console output from unrelated code.
      }
    };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    return {
      records,
      runtimeFailures: () =>
        records.filter(record => record.logTag === 'runtime_balance_authorization_failed'),
    };
  }

  function runtimeAuthorizationToken(
    options: {
      secret?: string;
      organizationId?: string;
      authorizationId?: string;
    } = {}
  ) {
    return jwt.sign(
      {
        version: 3,
        kiloUserId: 'user_123',
        apiTokenPepper: 'current-pepper',
        aud: ['kilo-api', 'kilo-gateway', 'session-ingest'],
        tokenPurpose: 'delegated-workload',
        credentialExchange: false,
        ...(options.organizationId ? { organizationId: options.organizationId } : {}),
        runtimeAuthorization: {
          id: options.authorizationId ?? '00000000-0000-4000-8000-000000000001',
          resourceKind: 'cloud-agent-next',
          resourceId: 'workspace_parent',
        },
      },
      options.secret ?? 'test-secret',
      { expiresIn: 3600 }
    );
  }

  describe('validateBalanceOnly', () => {
    it('attests trusted parent model credentials for balance checks without widening their audience or organization', async () => {
      const token = jwt.sign(
        {
          version: 3,
          kiloUserId: 'user_123',
          apiTokenPepper: 'current-pepper',
          aud: ['kilo-api', 'kilo-gateway', 'session-ingest'],
          tokenPurpose: 'delegated-workload',
          credentialExchange: false,
          runtimeAuthorization: {
            id: '12345678-1234-4234-8234-123456789abc',
            resourceKind: 'cloud-agent-next',
            resourceId: 'workspace_parent',
          },
        },
        'test-secret',
        { expiresIn: 3600 }
      );
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
        const headers = new Headers(init.headers);
        expect(headers.get('Authorization')).toBe(`Bearer ${token}`);
        const result = await verifyRuntimeProxyAttestation({
          secret: 'test-secret',
          audience: 'kilo-api',
          userId: 'user_123',
          bearer: token,
          value: headers.get(RUNTIME_PROXY_ATTESTATION_HEADER),
          authorizationId: '12345678-1234-4234-8234-123456789abc',
          resourceId: 'workspace_parent',
        });
        expect(result).toBe(true);
        return Response.json({ balance: 10, isDepleted: false });
      });
      await expect(validateBalanceOnly(token, undefined, mockEnv)).resolves.toEqual({
        success: true,
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'https://app.kilo.ai/api/profile/balance',
        expect.anything()
      );
      fetchMock.mockClear();
      await expect(validateBalanceOnly(token, 'wrong-org', mockEnv)).resolves.toMatchObject({
        success: false,
        status: 500,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    describe('runtime balance authorization failure logging', () => {
      it('logs classified secret read failures with bounded attribution', async () => {
        const logs = captureLogs();
        const env = {
          ...mockEnv,
          ENVIRONMENT: 'production',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
          STS: {
            getBundle: vi.fn(async () => ({
              status: 'ok',
              workload: 'cloud-agent-next',
              environment: 'production',
              etag: '"0123456789abcdef"',
              stale: false,
              fetchedAt: '2026-11-27T00:00:00.000Z',
              secrets: {},
              missing: ['NEXTAUTH_SECRET'],
            })),
          },
        } as unknown as Env;

        await expect(
          validateBalanceOnly(runtimeAuthorizationToken(), undefined, env)
        ).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Failed to verify runtime balance authorization',
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(logs.runtimeFailures()).toEqual([
          expect.objectContaining({
            stage: 'secret_read',
            secretReason: 'missing',
            retryable: false,
            errorClass: 'SecretUnavailableError',
          }),
        ]);
      });

      it('logs unclassified secret read failures', async () => {
        const logs = captureLogs();
        const env = {
          ...mockEnv,
          NEXTAUTH_SECRET: undefined,
          SECRETS_SOURCE: 'sts',
        } as unknown as Env;

        await expect(
          validateBalanceOnly(runtimeAuthorizationToken(), undefined, env)
        ).resolves.toMatchObject({ success: false, status: 500 });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(logs.runtimeFailures()).toEqual([
          expect.objectContaining({
            stage: 'secret_read',
            secretReason: 'unclassified',
            retryable: false,
            errorClass: 'Error',
          }),
        ]);
      });

      it('logs empty secrets distinctly', async () => {
        const logs = captureLogs();
        const env = { ...mockEnv, NEXTAUTH_SECRET: '' } as unknown as Env;

        await expect(
          validateBalanceOnly(runtimeAuthorizationToken(), undefined, env)
        ).resolves.toMatchObject({ success: false, status: 500 });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(logs.runtimeFailures()).toEqual([
          expect.objectContaining({
            stage: 'secret_read',
            secretReason: 'empty',
            retryable: false,
          }),
        ]);
      });

      it('logs token verification failures', async () => {
        const logs = captureLogs();
        const token = runtimeAuthorizationToken({ secret: 'wrong-secret' });

        await expect(validateBalanceOnly(token, undefined, mockEnv)).resolves.toMatchObject({
          success: false,
          status: 500,
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(logs.runtimeFailures()).toEqual([
          expect.objectContaining({
            stage: 'token_verification',
            errorClass: expect.any(String),
            error: expect.any(String),
          }),
        ]);
      });

      it('logs runtime authorization scope mismatches', async () => {
        const logs = captureLogs();
        const token = runtimeAuthorizationToken({ organizationId: 'org_123' });

        await expect(validateBalanceOnly(token, 'other-org', mockEnv)).resolves.toMatchObject({
          success: false,
          status: 500,
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(logs.runtimeFailures()).toEqual([
          expect.objectContaining({
            stage: 'authorization_scope',
            reason: 'organization_mismatch',
          }),
        ]);
      });

      it('logs attestation issuance failures and scrubs credentials', async () => {
        const logs = captureLogs();
        const token = runtimeAuthorizationToken();
        vi.mocked(issueRuntimeProxyAttestation).mockRejectedValueOnce(
          new Error(`attestation failed for ${token} using test-secret`)
        );

        await expect(validateBalanceOnly(token, undefined, mockEnv)).resolves.toMatchObject({
          success: false,
          status: 500,
        });
        expect(fetchMock).not.toHaveBeenCalled();
        const failures = logs.runtimeFailures();
        expect(failures).toEqual([
          expect.objectContaining({
            stage: 'attestation_issuance',
            errorClass: 'Error',
          }),
        ]);
        const serialized = JSON.stringify(failures);
        expect(serialized).not.toContain(token);
        expect(serialized).not.toContain('test-secret');
      });
    });

    describe('balance fetch failure logging', () => {
      function fetchFailureRecords(records: Record<string, unknown>[]) {
        return records.filter(record => Object.values(record).includes('Failed to fetch balance'));
      }

      it('redacts credentials and bounds oversized transport errors', async () => {
        const logs = captureLogs();
        const token = jwt.sign(
          {
            version: 3,
            kiloUserId: 'user_123',
            apiTokenPepper: 'current-pepper',
            aud: ['kilo-api'],
            tokenPurpose: 'delegated-workload',
            credentialExchange: false,
          },
          'test-secret',
          { expiresIn: 3600 }
        );
        const oversizedSuffix = `${'x'.repeat(5_000)}OVERSIZED_SUFFIX`;
        fetchMock.mockRejectedValue(
          new Error(`balance request failed for ${token} ${oversizedSuffix}`)
        );

        await expect(validateBalanceOnly(token, undefined, mockEnv)).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Failed to verify balance',
        });

        const failures = fetchFailureRecords(logs.records);
        expect(failures).toHaveLength(1);
        expect(failures[0]).toMatchObject({ errorClass: 'Error' });
        const loggedError = failures[0].error;
        expect(typeof loggedError).toBe('string');
        const errorText = loggedError as string;
        expect(new TextEncoder().encode(errorText).byteLength).toBeLessThanOrEqual(4096);
        expect(errorText).toContain('[redacted]');
        expect(errorText).not.toContain(token);
        expect(errorText).not.toContain('OVERSIZED_SUFFIX');
      });

      it('redacts runtime secrets and issued attestation headers from oversized transport errors', async () => {
        const logs = captureLogs();
        const runtimeSecret = 'test-secret';
        const token = runtimeAuthorizationToken();
        let attestingHeader = '';
        fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
          attestingHeader = new Headers(init.headers).get(RUNTIME_PROXY_ATTESTATION_HEADER) ?? '';
          throw new Error(
            `balance request failed for ${token} ${runtimeSecret} ${attestingHeader} ${'y'.repeat(5_000)}OVERSIZED_SUFFIX`
          );
        });

        await expect(validateBalanceOnly(token, undefined, mockEnv)).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Failed to verify balance',
        });
        expect(attestingHeader.length).toBeGreaterThan(0);

        const failures = fetchFailureRecords(logs.records);
        expect(failures).toHaveLength(1);
        expect(failures[0]).toMatchObject({ errorClass: 'Error' });
        const loggedError = failures[0].error;
        expect(typeof loggedError).toBe('string');
        const errorText = loggedError as string;
        expect(new TextEncoder().encode(errorText).byteLength).toBeLessThanOrEqual(4096);
        expect(errorText).toContain('[redacted]');
        expect(errorText).not.toContain(token);
        expect(errorText).not.toContain(runtimeSecret);
        expect(errorText).not.toContain(attestingHeader);
        expect(errorText).not.toContain('OVERSIZED_SUFFIX');
      });
    });

    it('fails closed if bearer classification throws', async () => {
      const decode = vi.spyOn(jwt, 'decode').mockImplementationOnce(() => {
        throw new Error('Malformed token');
      });
      try {
        await expect(validateBalanceOnly('malformed', undefined, mockEnv)).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Failed to verify balance',
        });
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        decode.mockRestore();
      }
    });

    it.each(['human-api', 'device-access'])(
      'checks balance with a %s control token without forwarding it to the API audience',
      async tokenPurpose => {
        const token = jwt.sign(
          {
            version: 3,
            kiloUserId: 'user_123',
            apiTokenPepper: 'current-pepper',
            env: 'test',
            aud: 'cloud-agent-next',
            tokenPurpose,
            credentialExchange: false,
            ...(tokenPurpose === 'device-access' ? { deviceSessionId: 'device_123' } : {}),
          },
          'test-secret',
          { expiresIn: 60 }
        );
        fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
          const headers = new Headers(init.headers);
          const bearer = headers.get('Authorization')?.slice('Bearer '.length) ?? '';
          try {
            await verifyKiloTokenForPolicy(bearer, 'test-secret', {
              audience: url.endsWith('/api/cloud-agent-next/balance')
                ? 'cloud-agent-next'
                : 'kilo-api',
              mode: 'required',
            });
            return Response.json({ balance: 10, isDepleted: false });
          } catch {
            return new Response('Unauthorized', { status: 401 });
          }
        });

        await expect(validateBalanceOnly(token, 'org_123', mockEnv)).resolves.toEqual({
          success: true,
        });
        expect(fetchMock).toHaveBeenCalledWith(
          'https://app.kilo.ai/api/cloud-agent-next/balance',
          expect.objectContaining({ method: 'GET' })
        );
        const headers = new Headers(fetchMock.mock.calls[0][1].headers);
        expect(headers.get('Authorization')).toBe(`Bearer ${token}`);
        expect(headers.get('X-KiloCode-OrganizationId')).toBe('org_123');
      }
    );

    it('routes array-audience control tokens to the cloud-agent-next balance endpoint', async () => {
      const token = jwt.sign(
        {
          version: 3,
          kiloUserId: 'user_123',
          apiTokenPepper: 'current-pepper',
          env: 'test',
          aud: ['cloud-agent-next'],
          tokenPurpose: 'human-api',
          credentialExchange: false,
        },
        'test-secret',
        { expiresIn: 60 }
      );
      fetchMock.mockResolvedValue(Response.json({ balance: 10, isDepleted: false }));

      await expect(validateBalanceOnly(token, 'org_123', mockEnv)).resolves.toEqual({
        success: true,
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'https://app.kilo.ai/api/cloud-agent-next/balance',
        expect.objectContaining({ method: 'GET' })
      );
    });

    it.each([
      ['missing audience', {}],
      ['empty audience array', { aud: [] }],
      ['duplicate audience entries', { aud: ['cloud-agent-next', 'cloud-agent-next'] }],
      ['non-control audience', { aud: ['kilo-api', 'kilo-gateway'] }],
    ])('routes %s tokens to the profile balance endpoint', async (_label, audienceClaim) => {
      const token = jwt.sign(
        {
          version: 3,
          kiloUserId: 'user_123',
          apiTokenPepper: 'current-pepper',
          env: 'test',
          tokenPurpose: 'human-api',
          credentialExchange: false,
          ...audienceClaim,
        },
        'test-secret',
        { expiresIn: 60 }
      );
      fetchMock.mockResolvedValue(Response.json({ balance: 10, isDepleted: false }));

      await expect(validateBalanceOnly(token, undefined, mockEnv)).resolves.toEqual({
        success: true,
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'https://app.kilo.ai/api/profile/balance',
        expect.objectContaining({ method: 'GET' })
      );
    });

    describe('balance validation', () => {
      it('returns 402 when balance is depleted', async () => {
        fetchMock.mockResolvedValue(Response.json({ balance: 0.5, isDepleted: true }));

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({
          success: false,
          status: 402,
          message: 'Insufficient credits: $1 minimum required',
        });
      });

      it('returns 402 when balance is below $1', async () => {
        // Just under $1
        fetchMock.mockResolvedValue(Response.json({ balance: 0.99, isDepleted: false }));

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({
          success: false,
          status: 402,
          message: 'Insufficient credits: $1 minimum required',
        });
      });

      it('returns 402 when balance is zero', async () => {
        fetchMock.mockResolvedValue(Response.json({ balance: 0, isDepleted: false }));

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({
          success: false,
          status: 402,
          message: 'Insufficient credits: $1 minimum required',
        });
      });

      it('returns 402 when balance is negative', async () => {
        fetchMock.mockResolvedValue(Response.json({ balance: -5, isDepleted: true }));

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({
          success: false,
          status: 402,
          message: 'Insufficient credits: $1 minimum required',
        });
      });
    });

    describe('error handling', () => {
      it('returns 500 when balance API returns error', async () => {
        fetchMock.mockResolvedValue({
          ok: false,
          status: 500,
        } as Response);

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({
          success: false,
          status: 500,
          message: 'Failed to verify balance',
        });
      });

      it('returns 500 when fetch throws', async () => {
        fetchMock.mockRejectedValue(new Error('Network error'));

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({
          success: false,
          status: 500,
          message: 'Failed to verify balance',
        });
      });

      it('returns 500 when response JSON is invalid', async () => {
        fetchMock.mockResolvedValue(new Response('not-json', { status: 200 }));

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({
          success: false,
          status: 500,
          message: 'Invalid balance response',
        });
      });

      it('returns 500 when the balance response body is missing', async () => {
        fetchMock.mockResolvedValue(new Response(null, { status: 200 }));

        await expect(validateBalanceOnly('valid-token', undefined, mockEnv)).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Invalid balance response',
        });
      });

      it('returns 500 when the balance response is not an object', async () => {
        fetchMock.mockResolvedValue(new Response('null', { status: 200 }));

        await expect(validateBalanceOnly('valid-token', undefined, mockEnv)).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Invalid balance response',
        });
      });

      it.each(['[]', '[{"balance":10,"isDepleted":false}]'])(
        'returns 500 when the balance response is a JSON array: %s',
        async body => {
          fetchMock.mockResolvedValue(new Response(body, { status: 200 }));

          await expect(validateBalanceOnly('valid-token', undefined, mockEnv)).resolves.toEqual({
            success: false,
            status: 500,
            message: 'Invalid balance response',
          });
        }
      );

      it('returns 500 when the balance response exceeds the bounded body limit', async () => {
        const cancel = vi.fn(async () => {});
        const oversized = JSON.stringify({
          balance: 5,
          isDepleted: false,
          padding: 'x'.repeat(64 * 1024),
        });
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(oversized));
          },
          cancel,
        });
        fetchMock.mockResolvedValue(new Response(stream, { status: 200 }));

        await expect(validateBalanceOnly('valid-token', undefined, mockEnv)).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Invalid balance response',
        });
        await Promise.resolve();
        expect(cancel).toHaveBeenCalledTimes(1);
      });

      it('returns 402 when balance is not a number', async () => {
        fetchMock.mockResolvedValue(Response.json({ balance: 'not-a-number', isDepleted: false }));

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({
          success: false,
          status: 402,
          message: 'Insufficient credits: $1 minimum required',
        });
      });
    });

    describe('successful validation', () => {
      it('returns success when balance is sufficient', async () => {
        // $5
        fetchMock.mockResolvedValue(Response.json({ balance: 5, isDepleted: false }));

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({ success: true });
      });

      it('returns success with exactly $1 balance', async () => {
        // Exactly $1
        fetchMock.mockResolvedValue(Response.json({ balance: 1, isDepleted: false }));

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({ success: true });
      });

      it('uses default API URL when KILOCODE_BACKEND_BASE_URL not configured', async () => {
        fetchMock.mockResolvedValue(Response.json({ balance: 5, isDepleted: false }));
        const envWithoutBackendUrl = { ...mockEnv, KILOCODE_BACKEND_BASE_URL: undefined };

        const result = await validateBalanceOnly(
          'valid-token',
          undefined,
          envWithoutBackendUrl as Env
        );

        expect(result).toEqual({ success: true });
        // Should use default URL https://api.kilo.ai
        expect(fetchMock).toHaveBeenCalledWith(
          'https://api.kilo.ai/api/profile/balance',
          expect.objectContaining({
            method: 'GET',
          })
        );
      });
    });

    describe('fault injection', () => {
      const INJECTED_FAULTS = [
        'rate_limited_429',
        'bad_gateway_502',
        'timeout',
        'socket_crash',
        'truncated_stream',
      ] as const;

      function seededShuffle<T>(items: readonly T[], seed: number): T[] {
        const shuffled = [...items];
        let state = seed >>> 0;
        const next = () => {
          state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
          return state / 0x1_0000_0000;
        };
        for (let index = shuffled.length - 1; index > 0; index -= 1) {
          const swapIndex = Math.floor(next() * (index + 1));
          const current = shuffled[index];
          shuffled[index] = shuffled[swapIndex];
          shuffled[swapIndex] = current;
        }
        return shuffled;
      }

      type InjectedFault = (typeof INJECTED_FAULTS)[number];

      function unreadStream(
        chunk: string,
        cancel: () => Promise<void>
      ): ReadableStream<Uint8Array> {
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(chunk));
          },
          cancel,
        });
      }

      function createFaultFetch(fault: InjectedFault) {
        const state: { abortSignal?: AbortSignal; cancel?: ReturnType<typeof vi.fn> } = {};
        const fetchImpl = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
          state.abortSignal = init?.signal ?? undefined;
          switch (fault) {
            case 'rate_limited_429': {
              const cancel = vi.fn(async () => {});
              state.cancel = cancel;
              return Promise.resolve(
                new Response(unreadStream('rate limited', cancel), { status: 429 })
              );
            }
            case 'bad_gateway_502': {
              const cancel = vi.fn(async () => {});
              state.cancel = cancel;
              return Promise.resolve(
                new Response(unreadStream('data: upstream failure\n\n', cancel), {
                  status: 502,
                  headers: { 'content-type': 'text/event-stream' },
                })
              );
            }
            case 'truncated_stream': {
              const cancel = vi.fn(async () => {});
              state.cancel = cancel;
              return Promise.resolve(
                new Response(unreadStream('{"balance":', cancel), {
                  status: 502,
                  headers: { 'content-type': 'application/json', 'content-length': '128' },
                })
              );
            }
            case 'socket_crash':
              return Promise.reject(new TypeError('fetch failed'));
            case 'timeout':
              return new Promise<Response>((_resolve, reject) => {
                const signal = init?.signal;
                if (!signal) return;
                if (signal.aborted) {
                  reject(signal.reason);
                  return;
                }
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
              });
            default:
              return Promise.resolve(new Response('not found', { status: 404 }));
          }
        });
        return { fetchImpl, state };
      }

      it('clears the bounded timeout on fast responses', async () => {
        expect(BALANCE_VALIDATION_TIMEOUT_MS).toBeGreaterThan(0);
        const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
        const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
        try {
          fetchMock.mockResolvedValue(Response.json({ balance: 10, isDepleted: false }));

          await expect(validateBalanceOnly('valid-token', undefined, mockEnv)).resolves.toEqual({
            success: true,
          });

          const timerIndex = setTimeoutSpy.mock.calls.findIndex(
            call => call[1] === BALANCE_VALIDATION_TIMEOUT_MS
          );
          expect(timerIndex).toBeGreaterThanOrEqual(0);
          expect(clearTimeoutSpy).toHaveBeenCalledWith(
            setTimeoutSpy.mock.results[timerIndex]?.value
          );
          expect(fetchMock).toHaveBeenCalledWith(
            'https://app.kilo.ai/api/profile/balance',
            expect.objectContaining({ signal: expect.any(AbortSignal) })
          );
        } finally {
          setTimeoutSpy.mockRestore();
          clearTimeoutSpy.mockRestore();
        }
      });

      it('propagates the bounded timeout abort to fetch and clears the timer', async () => {
        vi.useFakeTimers();
        let abortSignal: AbortSignal | undefined;
        const fetchImpl = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
          const signal = init?.signal ?? undefined;
          abortSignal = signal;
          if (!signal) return new Promise<Response>(() => {});
          return new Promise<Response>((_resolve, reject) => {
            if (signal.aborted) {
              reject(signal.reason);
              return;
            }
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        });
        vi.stubGlobal('fetch', fetchImpl);

        const pending = validateBalanceOnly('valid-token', undefined, mockEnv);
        await Promise.resolve();
        expect(abortSignal).toBeInstanceOf(AbortSignal);
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        await vi.advanceTimersByTimeAsync(BALANCE_VALIDATION_TIMEOUT_MS - 1);
        expect(abortSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Failed to verify balance',
        });
        expect(abortSignal?.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('cancels unread non-OK streaming response bodies promptly', async () => {
        const cancel = vi.fn(async () => {});
        const response = new Response(unreadStream('data: upstream failure\n\n', cancel), {
          status: 502,
          headers: { 'content-type': 'text/event-stream' },
        });
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => response)
        );

        await expect(validateBalanceOnly('valid-token', undefined, mockEnv)).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Failed to verify balance',
        });
        await Promise.resolve();
        expect(cancel).toHaveBeenCalledTimes(1);
      });

      it.each(seededShuffle(INJECTED_FAULTS, 0xc10d))(
        'fails closed on seeded %s stub fault without hanging',
        async fault => {
          vi.useFakeTimers();
          const { fetchImpl, state } = createFaultFetch(fault);
          vi.stubGlobal('fetch', fetchImpl);

          const pending = validateBalanceOnly('valid-token', undefined, mockEnv);
          if (fault === 'timeout') {
            await Promise.resolve();
            expect(state.abortSignal).toBeInstanceOf(AbortSignal);
            expect(vi.getTimerCount()).toBeGreaterThan(0);
            await vi.advanceTimersByTimeAsync(BALANCE_VALIDATION_TIMEOUT_MS);
          }

          await expect(pending).resolves.toEqual({
            success: false,
            status: 500,
            message: 'Failed to verify balance',
          });
          if (state.cancel) {
            await Promise.resolve();
            expect(state.cancel).toHaveBeenCalledTimes(1);
          }
        }
      );

      it('does not stall when unread non-OK body cancellation never settles', async () => {
        const cancel = vi.fn(() => new Promise<void>(() => {}));
        const response = new Response(unreadStream('unread upstream body', cancel), {
          status: 429,
        });
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => response)
        );

        await expect(
          withDeadline(validateBalanceOnly('valid-token', undefined, mockEnv), 1_000)
        ).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Failed to verify balance',
        });
        expect(cancel).toHaveBeenCalledTimes(1);
      });

      it('ignores unread body cancellation failures without changing the result', async () => {
        const cancel = vi.fn(async () => {
          throw new Error('cancel teardown failed');
        });
        const response = new Response(unreadStream('partial upstream failure', cancel), {
          status: 502,
        });
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => response)
        );

        await expect(
          withDeadline(validateBalanceOnly('valid-token', undefined, mockEnv), 1_000)
        ).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Failed to verify balance',
        });
        expect(cancel).toHaveBeenCalledTimes(1);
      });

      it('finalizes an unread OK response body when JSON parsing fails', async () => {
        const cancel = vi.fn(async () => {});
        let released = false;
        let getReaderCalls = 0;
        const response = {
          ok: true,
          status: 200,
          statusText: 'OK',
          body: {
            getReader: () => {
              getReaderCalls += 1;
              // Fail fetchWithTimeout's wrapping read so the original body stays observable.
              if (getReaderCalls === 1) throw new TypeError('no wrapper');
              return {
                read: async () => {
                  if (released) return { done: true, value: undefined };
                  released = true;
                  return { done: false, value: new TextEncoder().encode('{') };
                },
                releaseLock: () => {},
              };
            },
            cancel,
          },
        } as unknown as Response;
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => response)
        );

        await expect(validateBalanceOnly('valid-token', undefined, mockEnv)).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Invalid balance response',
        });
        await Promise.resolve();
        expect(cancel).toHaveBeenCalledTimes(1);
      });

      it('bounds a stalled successful response body read', async () => {
        vi.useFakeTimers();
        let abortSignal: AbortSignal | undefined;
        const fetchImpl = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
          abortSignal = init?.signal ?? undefined;
          const signal = abortSignal;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"balance":'));
              if (!signal) return;
              signal.addEventListener('abort', () => controller.error(signal.reason), {
                once: true,
              });
            },
          });
          return Promise.resolve(new Response(stream, { status: 200 }));
        });
        vi.stubGlobal('fetch', fetchImpl);

        const pending = validateBalanceOnly('valid-token', undefined, mockEnv);
        await Promise.resolve();
        expect(abortSignal).toBeInstanceOf(AbortSignal);
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        await vi.advanceTimersByTimeAsync(BALANCE_VALIDATION_TIMEOUT_MS);
        await expect(pending).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Invalid balance response',
        });
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    describe('local HTTP stub fault injection', () => {
      // Give loopback header delivery enough headroom on loaded CI runners so
      // stalled-body tests observe the timeout during body consumption rather
      // than failing earlier during the fetch itself.
      const LOCAL_TIMEOUT_MS = 200;
      const STUB_FAULTS = [
        'redirect',
        'stalled_headers',
        'stalled_json',
        'truncated',
        'rate_limited_429',
        'bad_gateway_502',
        'socket_reset',
      ] as const;
      type StubFault = (typeof STUB_FAULTS)[number];

      function seededOrder<T>(items: readonly T[], seed: number): T[] {
        const shuffled = [...items];
        let state = seed >>> 0;
        const next = () => {
          state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
          return state / 0x1_0000_0000;
        };
        for (let index = shuffled.length - 1; index > 0; index -= 1) {
          const swapIndex = Math.floor(next() * (index + 1));
          const current = shuffled[index];
          shuffled[index] = shuffled[swapIndex];
          shuffled[swapIndex] = current;
        }
        return shuffled;
      }

      async function startStub(handler: (req: IncomingMessage, res: ServerResponse) => void) {
        const server = createServer(handler);
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', () => resolve());
        });
        const { port } = server.address() as AddressInfo;
        return {
          backendUrl: `http://127.0.0.1:${port}`,
          close: () =>
            new Promise<void>(resolve => {
              server.closeAllConnections();
              server.close(() => resolve());
            }),
        };
      }

      function localEnv(backendUrl: string): Env {
        return { ...mockEnv, KILOCODE_BACKEND_BASE_URL: backendUrl } as unknown as Env;
      }

      beforeEach(() => {
        global.fetch = originalFetch;
      });

      it('fails closed on a 302 redirect without requesting the redirect target', async () => {
        let targetRequests = 0;
        const stub = await startStub((req, res) => {
          if (req.url === '/redirect-target') {
            targetRequests += 1;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ balance: 10, isDepleted: false }));
            return;
          }
          res.writeHead(302, { location: '/redirect-target' });
          res.end('redirect');
        });
        try {
          await expect(
            withDeadline(
              validateBalanceOnly('valid-token', undefined, localEnv(stub.backendUrl)),
              1_500
            )
          ).resolves.toEqual({
            success: false,
            status: 500,
            message: 'Failed to verify balance',
          });
          expect(targetRequests).toBe(0);
        } finally {
          await stub.close();
        }
      });

      it('cancels unread 302 redirect response bodies without stalling', async () => {
        let targetRequests = 0;
        let resolveBodyClosed: (() => void) | undefined;
        const bodyClosed = new Promise<void>(resolve => {
          resolveBodyClosed = resolve;
        });
        const stub = await startStub((req, res) => {
          if (req.url === '/redirect-target') {
            targetRequests += 1;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ balance: 10, isDepleted: false }));
            return;
          }
          res.writeHead(302, {
            location: '/redirect-target',
            'content-type': 'application/json',
            'transfer-encoding': 'chunked',
          });
          res.write('{"balance":10');
          res.on('close', () => resolveBodyClosed?.());
        });
        try {
          await expect(
            withDeadline(
              validateBalanceOnly('valid-token', undefined, localEnv(stub.backendUrl)),
              1_500
            )
          ).resolves.toEqual({
            success: false,
            status: 500,
            message: 'Failed to verify balance',
          });
          await withDeadline(bodyClosed, 1_000);
          expect(targetRequests).toBe(0);
        } finally {
          await stub.close();
        }
      });

      it('bounds stalled response headers with the configured timeout', async () => {
        const stub = await startStub(() => {});
        try {
          await expect(
            withDeadline(
              validateBalanceOnly(
                'valid-token',
                undefined,
                localEnv(stub.backendUrl),
                undefined,
                LOCAL_TIMEOUT_MS
              ),
              1_500
            )
          ).resolves.toEqual({
            success: false,
            status: 500,
            message: 'Failed to verify balance',
          });
        } finally {
          await stub.close();
        }
      });

      it('bounds a stalled partial JSON body with the configured timeout', async () => {
        const stub = await startStub((_req, res) => {
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-length': '64',
          });
          res.write('{"balance":');
        });
        try {
          await expect(
            withDeadline(
              validateBalanceOnly(
                'valid-token',
                undefined,
                localEnv(stub.backendUrl),
                undefined,
                LOCAL_TIMEOUT_MS
              ),
              1_500
            )
          ).resolves.toEqual({
            success: false,
            status: 500,
            message: 'Invalid balance response',
          });
        } finally {
          await stub.close();
        }
      });

      it('fails closed on a truncated JSON body and on a socket reset', async () => {
        const truncated = await startStub((_req, res) => {
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-length': '128',
          });
          res.write('{"balance":10');
          setTimeout(() => res.socket?.destroy(), 5);
        });
        const reset = await startStub(req => {
          req.socket.destroy();
        });
        try {
          const truncatedResult = await withDeadline(
            validateBalanceOnly(
              'valid-token',
              undefined,
              localEnv(truncated.backendUrl),
              undefined,
              LOCAL_TIMEOUT_MS
            ),
            1_500
          );
          expect(truncatedResult).toMatchObject({ success: false, status: 500 });

          const resetResult = await withDeadline(
            validateBalanceOnly(
              'valid-token',
              undefined,
              localEnv(reset.backendUrl),
              undefined,
              LOCAL_TIMEOUT_MS
            ),
            1_500
          );
          expect(resetResult).toEqual({
            success: false,
            status: 500,
            message: 'Failed to verify balance',
          });
        } finally {
          await truncated.close();
          await reset.close();
        }
      });

      const STREAMING_ERROR_BODIES: ReadonlyArray<readonly [number, string]> = [
        [429, 'text/plain'],
        [502, 'text/event-stream'],
      ];

      it.each(STREAMING_ERROR_BODIES)(
        'fails closed and cancels an unread %i %s streaming error body',
        async (status, type) => {
          let resolveBodyClosed: (() => void) | undefined;
          const bodyClosed = new Promise<void>(resolve => {
            resolveBodyClosed = resolve;
          });
          const stub = await startStub((_req, res) => {
            res.writeHead(status, {
              'content-type': type,
              'transfer-encoding': 'chunked',
            });
            res.write('upstream failure');
            res.on('close', () => resolveBodyClosed?.());
          });
          try {
            await expect(
              withDeadline(
                validateBalanceOnly(
                  'valid-token',
                  undefined,
                  localEnv(stub.backendUrl),
                  undefined,
                  LOCAL_TIMEOUT_MS * 25
                ),
                1_500
              )
            ).resolves.toEqual({
              success: false,
              status: 500,
              message: 'Failed to verify balance',
            });
            await withDeadline(bodyClosed, 1_000);
          } finally {
            await stub.close();
          }
        }
      );

      it('fails closed under a seeded concurrent fault storm', async () => {
        const scenario: StubFault[] = seededOrder([...STUB_FAULTS, ...STUB_FAULTS], 0x5eed);
        const stubs: Awaited<ReturnType<typeof startStub>>[] = [];

        function handlerFor(fault: StubFault): (req: IncomingMessage, res: ServerResponse) => void {
          return (req, res) => {
            if (fault === 'redirect') {
              if (req.url === '/redirect-target') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ balance: 10, isDepleted: false }));
                return;
              }
              res.writeHead(302, { location: '/redirect-target' });
              res.end('redirect');
              return;
            }
            if (fault === 'stalled_headers') return;
            if (fault === 'stalled_json') {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.write('{"balance":');
              return;
            }
            if (fault === 'truncated') {
              res.writeHead(200, {
                'content-type': 'application/json',
                'content-length': '128',
              });
              res.write('{"balance":10');
              setTimeout(() => res.socket?.destroy(), 5);
              return;
            }
            if (fault === 'socket_reset') {
              req.socket.destroy();
              return;
            }
            res.writeHead(fault === 'rate_limited_429' ? 429 : 502, {
              'content-type': fault === 'rate_limited_429' ? 'text/plain' : 'text/event-stream',
              'transfer-encoding': 'chunked',
            });
            res.write('upstream failure');
          };
        }

        try {
          for (const fault of scenario) {
            stubs.push(await startStub(handlerFor(fault)));
          }
          const results = await withDeadline(
            Promise.all(
              stubs.map(stub =>
                validateBalanceOnly(
                  'valid-token',
                  undefined,
                  localEnv(stub.backendUrl),
                  undefined,
                  LOCAL_TIMEOUT_MS
                )
              )
            ),
            3_000
          );
          expect(results).toEqual(
            scenario.map(() => ({
              success: false,
              status: 500,
              message: expect.any(String),
            }))
          );
        } finally {
          await Promise.all(stubs.map(stub => stub.close()));
        }
      });
    });

    describe('organization header', () => {
      it('includes X-KiloCode-OrganizationId header when orgId provided', async () => {
        fetchMock.mockResolvedValue(Response.json({ balance: 5, isDepleted: false }));

        const orgId = '11111111-2222-3333-4444-555555555555';
        await validateBalanceOnly('valid-token', orgId, mockEnv);

        expect(fetchMock).toHaveBeenCalledWith(
          `${mockEnv.KILOCODE_BACKEND_BASE_URL}/api/profile/balance`,
          expect.objectContaining({
            method: 'GET',
            headers: expect.any(Headers) as unknown,
          })
        );

        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        const headers = init.headers as Headers;
        expect(headers.get('Authorization')).toBe('Bearer valid-token');
        expect(headers.get('X-KiloCode-OrganizationId')).toBe(orgId);
      });

      it('does not include X-KiloCode-OrganizationId header when orgId not provided', async () => {
        fetchMock.mockResolvedValue(Response.json({ balance: 5, isDepleted: false }));

        await validateBalanceOnly('valid-token', undefined, mockEnv);

        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        const headers = init.headers as Headers;
        expect(headers.get('Authorization')).toBe('Bearer valid-token');
        expect(headers.get('X-KiloCode-OrganizationId')).toBeNull();
      });
    });
  });

  describe('extractProcedureName', () => {
    it('extracts procedure name from valid tRPC path', () => {
      expect(extractProcedureName('/trpc/initiateSessionStream')).toBe('initiateSessionStream');
      expect(extractProcedureName('/trpc/sendMessageStream')).toBe('sendMessageStream');
      expect(extractProcedureName('/trpc/deleteSession')).toBe('deleteSession');
    });

    it('handles paths with query strings', () => {
      expect(extractProcedureName('/trpc/initiateSessionStream?batch=1')).toBe(
        'initiateSessionStream'
      );
    });

    it('returns null for non-tRPC paths', () => {
      expect(extractProcedureName('/api/health')).toBeNull();
      expect(extractProcedureName('/health')).toBeNull();
      expect(extractProcedureName('/')).toBeNull();
    });

    it('returns null for malformed tRPC paths', () => {
      expect(extractProcedureName('/trpc')).toBeNull();
      expect(extractProcedureName('/trpc/')).toBeNull();
    });
  });

  describe('extractProcedureNames', () => {
    it('returns a single procedure for non-batch requests', () => {
      expect(extractProcedureNames('/trpc/start', false)).toEqual(['start']);
      expect(extractProcedureNames('/trpc/start/', false)).toEqual(['start']);
      expect(extractProcedureNames('/trpc/start,send', false)).toEqual(['start,send']);
    });

    it('splits batch paths at commas', () => {
      expect(extractProcedureNames('/trpc/start,send', true)).toEqual(['start', 'send']);
      expect(extractProcedureNames('/trpc/start,send/', true)).toEqual(['start', 'send']);
    });

    it('keeps empty batch segments so call positions match their inputs', () => {
      expect(extractProcedureNames('/trpc/,,send', true)).toEqual(['', '', 'send']);
      expect(extractProcedureNames('/trpc/send,,send', true)).toEqual(['send', '', 'send']);
      expect(extractProcedureNames('/trpc/send,', true)).toEqual(['send', '']);
    });

    it('decodes encoded batch separators before splitting', () => {
      expect(extractProcedureNames('/trpc/start%2Csend', true)).toEqual(['start', 'send']);
      expect(extractProcedureNames('/trpc/,,%73end', true)).toEqual(['', '', 'send']);
    });

    it('returns an empty list for non-tRPC or empty paths', () => {
      expect(extractProcedureNames('/', true)).toEqual([]);
      expect(extractProcedureNames('/trpc', true)).toEqual([]);
      expect(extractProcedureNames('/trpc/', true)).toEqual([]);
      expect(extractProcedureNames('/trpcextra/start', true)).toEqual([]);
    });

    it('returns null when the path cannot be decoded', () => {
      expect(extractProcedureNames('/trpc/start%ZZ', true)).toBeNull();
    });

    it.each(['/trpc//start', '/trpc/%2Fstart', '/trpc/x%2Fstart', '/trpc/%2573tart'])(
      'returns null for the ambiguous path %s',
      pathname => {
        expect(extractProcedureNames(pathname, true)).toBeNull();
        expect(extractProcedureNames(pathname, false)).toBeNull();
      }
    );
  });

  describe('readTrpcCalls', () => {
    it('maps each batch input by call index', async () => {
      const request = new Request('https://worker.test/trpc/start%2Csend?batch=1', {
        method: 'POST',
        body: JSON.stringify({
          0: { options: { kilocodeOrganizationId: 'org-a' } },
          1: { id: 'b' },
        }),
      });

      await expect(readTrpcCalls(request, new URL(request.url))).resolves.toEqual({
        success: true,
        isBatch: true,
        calls: [
          { procedure: 'start', input: { options: { kilocodeOrganizationId: 'org-a' } } },
          { procedure: 'send', input: { id: 'b' } },
        ],
      });
    });

    it('keeps inputs attached to their original position around empty segments', async () => {
      const request = new Request('https://worker.test/trpc/,,send?batch=1', {
        method: 'POST',
        body: JSON.stringify({
          0: { options: { kilocodeOrganizationId: 'org-a' } },
          2: { id: 'c' },
        }),
      });

      await expect(readTrpcCalls(request, new URL(request.url))).resolves.toEqual({
        success: true,
        isBatch: true,
        calls: [
          { procedure: '', input: { options: { kilocodeOrganizationId: 'org-a' } } },
          { procedure: '', input: undefined },
          { procedure: 'send', input: { id: 'c' } },
        ],
      });
    });

    it('keeps empty positions when an encoded comma adds a procedure', async () => {
      const request = new Request('https://worker.test/trpc/,start%2Csend?batch=1', {
        method: 'POST',
        body: JSON.stringify({
          0: { id: 'a' },
          1: { id: 'b' },
          2: { id: 'c' },
        }),
      });

      await expect(readTrpcCalls(request, new URL(request.url))).resolves.toEqual({
        success: true,
        isBatch: true,
        calls: [
          { procedure: '', input: { id: 'a' } },
          { procedure: 'start', input: { id: 'b' } },
          { procedure: 'send', input: { id: 'c' } },
        ],
      });
    });

    it('reads GET inputs from the query parameter', async () => {
      const input = encodeURIComponent(JSON.stringify({ kilocodeOrganizationId: 'org-a' }));
      const request = new Request(`https://worker.test/trpc/getSandboxStatus?input=${input}`);

      await expect(readTrpcCalls(request, new URL(request.url))).resolves.toEqual({
        success: true,
        isBatch: false,
        calls: [{ procedure: 'getSandboxStatus', input: { kilocodeOrganizationId: 'org-a' } }],
      });
    });

    it.each([
      ['a non-object batch body', JSON.stringify(['start'])],
      ['invalid JSON', '{'],
    ])('rejects %s', async (_name, body) => {
      const request = new Request('https://worker.test/trpc/start?batch=1', {
        method: 'POST',
        body,
      });

      await expect(readTrpcCalls(request, new URL(request.url))).resolves.toEqual({
        success: false,
        message: 'Invalid request body',
      });
    });

    it('keeps empty POST bodies as undefined input', async () => {
      for (const request of [
        new Request('https://worker.test/trpc/start', { method: 'POST' }),
        new Request('https://worker.test/trpc/start', { method: 'POST', body: '' }),
      ]) {
        await expect(readTrpcCalls(request, new URL(request.url))).resolves.toEqual({
          success: true,
          isBatch: false,
          calls: [{ procedure: 'start', input: undefined }],
        });
      }
    });

    it('rejects a POST body larger than the tRPC byte limit', async () => {
      const request = new Request('https://worker.test/trpc/start', {
        method: 'POST',
        body: JSON.stringify({ data: 'x'.repeat(TRPC_MAX_BODY_BYTES) }),
      });

      await expect(readTrpcCalls(request, new URL(request.url))).resolves.toEqual({
        success: false,
        message: 'Invalid request body',
      });
    });

    it('rejects a disturbed POST body instead of throwing', async () => {
      const request = new Request('https://worker.test/trpc/start', {
        method: 'POST',
        body: '{}',
      });
      await request.text();

      await expect(readTrpcCalls(request, new URL(request.url))).resolves.toEqual({
        success: false,
        message: 'Invalid request body',
      });
    });

    it('rejects a locked POST body instead of throwing', async () => {
      const request = new Request('https://worker.test/trpc/start', {
        method: 'POST',
        body: '{}',
      });
      const reader = request.body!.getReader();
      try {
        await expect(readTrpcCalls(request, new URL(request.url))).resolves.toEqual({
          success: false,
          message: 'Invalid request body',
        });
      } finally {
        reader.releaseLock();
      }
    });
  });

  describe('extractBalanceRequestScope', () => {
    it('uses only the nested options organization for start', () => {
      expect(
        extractBalanceRequestScope('start', {
          kilocodeOrganizationId: 'org-top-level',
          options: { kilocodeOrganizationId: 'org-options' },
        })
      ).toEqual({ orgId: 'org-options' });

      expect(
        extractBalanceRequestScope('start', { kilocodeOrganizationId: 'org-top-level' })
      ).toEqual({ orgId: undefined, sessionId: undefined });
    });

    it('reads the session identifier and caller-supplied expected organization', () => {
      expect(
        extractBalanceRequestScope('send', {
          cloudAgentSessionId: 'agent-123',
          kilocodeOrganizationId: 'org-expected',
        })
      ).toEqual({ orgId: 'org-expected', sessionId: 'agent-123' });
    });

    it('returns an empty scope for non-object inputs', () => {
      expect(extractBalanceRequestScope('start', null)).toEqual({});
      expect(extractBalanceRequestScope('start', 'start')).toEqual({});
    });
  });

  describe('extractOrgIdFromUrl', () => {
    it('extracts orgId from basic URL with simple string value', () => {
      const input = { kilocodeOrganizationId: 'org-123' };
      const url = new URL(
        `https://example.com/trpc/test?input=${encodeURIComponent(JSON.stringify(input))}`
      );
      expect(extractOrgIdFromUrl(url)).toBe('org-123');
    });

    it('handles URL-encoded values without double-decoding (regression test)', () => {
      // This canary string was used to detect the original double-decoding bug.
      // When URL-encoded:
      // - `%` in `95%` becomes `%25`
      // - `+` becomes `%2B`
      // If double-decoding occurred, `%25` would incorrectly become `%`
      const canaryString = 'decode test +95% and 75%';
      const input = { kilocodeOrganizationId: canaryString };
      const url = new URL(
        `https://example.com/trpc/test?input=${encodeURIComponent(JSON.stringify(input))}`
      );

      // url.searchParams.get() decodes once, and JSON.parse handles the rest
      // The function should NOT double-decode
      expect(extractOrgIdFromUrl(url)).toBe(canaryString);
    });

    it('returns undefined when input parameter is missing', () => {
      const url = new URL('https://example.com/trpc/test');
      expect(extractOrgIdFromUrl(url)).toBeUndefined();
    });

    it('throws an error when input parameter is invalid JSON', () => {
      const url = new URL('https://example.com/trpc/test?input=not-valid-json');
      expect(() => extractOrgIdFromUrl(url)).toThrow('Failed to parse tRPC input');
    });

    it('returns undefined when kilocodeOrganizationId field is missing from input', () => {
      const input = { sessionId: 'session-456' };
      const url = new URL(
        `https://example.com/trpc/test?input=${encodeURIComponent(JSON.stringify(input))}`
      );
      expect(extractOrgIdFromUrl(url)).toBeUndefined();
    });

    it('returns undefined when kilocodeOrganizationId is not a string', () => {
      const input = { kilocodeOrganizationId: 12345 };
      const url = new URL(
        `https://example.com/trpc/test?input=${encodeURIComponent(JSON.stringify(input))}`
      );
      expect(extractOrgIdFromUrl(url)).toBeUndefined();
    });

    it('returns undefined when input is null', () => {
      const url = new URL(`https://example.com/trpc/test?input=${encodeURIComponent('null')}`);
      expect(extractOrgIdFromUrl(url)).toBeUndefined();
    });
  });

  describe('BALANCE_REQUIRED_MUTATIONS', () => {
    it('contains expected V2 mutation procedures', () => {
      expect(BALANCE_REQUIRED_MUTATIONS.has('initiateFromKilocodeSessionV2')).toBe(true);
      expect(BALANCE_REQUIRED_MUTATIONS.has('sendMessageV2')).toBe(true);
    });

    it('does not contain non-balance-required procedures', () => {
      expect(BALANCE_REQUIRED_MUTATIONS.has('deleteSession')).toBe(false);
      expect(BALANCE_REQUIRED_MUTATIONS.has('getSessionLogs')).toBe(false);
      expect(BALANCE_REQUIRED_MUTATIONS.has('prepareSession')).toBe(false);
    });
  });
});
