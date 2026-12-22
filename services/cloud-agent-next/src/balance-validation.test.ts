import { createServer, type RequestListener, type Server, type ServerResponse } from 'node:http';
import jwt from 'jsonwebtoken';
import { verifyKiloTokenForPolicy } from '@kilocode/worker-utils/kilo-token-policy';
import {
  RUNTIME_PROXY_ATTESTATION_HEADER,
  verifyRuntimeProxyAttestation,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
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

vi.mock('./logger.js', () => ({
  logger: {
    withFields: () => ({ error: vi.fn(), warn: vi.fn() }),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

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

  const servers = new Set<Server>();

  async function startStubServer(listener: RequestListener): Promise<string> {
    const server = createServer(listener);
    servers.add(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP stub address');
    }
    return `http://127.0.0.1:${address.port}`;
  }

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

  afterEach(async () => {
    global.fetch = originalFetch;
    vi.useRealTimers();
    await Promise.all(
      [...servers].map(
        server =>
          new Promise<void>(resolve => {
            server.closeAllConnections();
            server.close(() => resolve());
          })
      )
    );
    servers.clear();
  });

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

    describe('balance validation', () => {
      it('returns 402 when balance is depleted', async () => {
        fetchMock.mockResolvedValue({
          ok: true,
          json: async () => ({ balance: 0.5, isDepleted: true }),
        } as Response);

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({
          success: false,
          status: 402,
          message: 'Insufficient credits: $1 minimum required',
        });
      });

      it('returns 402 when balance is below $1', async () => {
        fetchMock.mockResolvedValue({
          ok: true,
          json: async () => ({ balance: 0.99, isDepleted: false }), // Just under $1
        } as Response);

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({
          success: false,
          status: 402,
          message: 'Insufficient credits: $1 minimum required',
        });
      });

      it('returns 402 when balance is zero', async () => {
        fetchMock.mockResolvedValue({
          ok: true,
          json: async () => ({ balance: 0, isDepleted: false }),
        } as Response);

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({
          success: false,
          status: 402,
          message: 'Insufficient credits: $1 minimum required',
        });
      });

      it('returns 402 when balance is negative', async () => {
        fetchMock.mockResolvedValue({
          ok: true,
          json: async () => ({ balance: -5, isDepleted: true }),
        } as Response);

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
        fetchMock.mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => {
            throw new Error('Invalid JSON');
          },
        } as unknown as Response);

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({
          success: false,
          status: 500,
          message: 'Invalid balance response',
        });
      });

      it('returns 402 when balance is not a number', async () => {
        fetchMock.mockResolvedValue({
          ok: true,
          json: async () => ({ balance: 'not-a-number', isDepleted: false }),
        } as Response);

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
        fetchMock.mockResolvedValue({
          ok: true,
          json: async () => ({ balance: 5, isDepleted: false }), // $5
        } as Response);

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({ success: true });
      });

      it('returns success with exactly $1 balance', async () => {
        fetchMock.mockResolvedValue({
          ok: true,
          json: async () => ({ balance: 1, isDepleted: false }), // Exactly $1
        } as Response);

        const result = await validateBalanceOnly('valid-token', undefined, mockEnv);

        expect(result).toEqual({ success: true });
      });

      it('uses default API URL when KILOCODE_BACKEND_BASE_URL not configured', async () => {
        fetchMock.mockResolvedValue({
          ok: true,
          json: async () => ({ balance: 5, isDepleted: false }),
        } as Response);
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

      function injectFault(fault: (typeof INJECTED_FAULTS)[number], response: ServerResponse) {
        switch (fault) {
          case 'rate_limited_429':
            response.writeHead(429, { 'content-type': 'text/plain' });
            response.end('rate limited');
            return;
          case 'bad_gateway_502':
            response.writeHead(502, { 'content-type': 'text/event-stream' });
            response.write('data: upstream failure\n\n');
            return;
          case 'truncated_stream':
            response.writeHead(502, {
              'content-type': 'application/json',
              'content-length': '128',
            });
            response.flushHeaders();
            response.end('{"balance":');
            return;
          case 'socket_crash':
            response.destroy();
            return;
          case 'timeout':
            return;
          default:
            response.writeHead(404);
            response.end();
        }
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

      it('cancels unread non-OK streaming response bodies promptly', async () => {
        const closed = Promise.withResolvers<void>();
        const baseUrl = await startStubServer((_request, response) => {
          response.writeHead(502, { 'content-type': 'text/event-stream' });
          response.write('data: upstream failure\n\n');
          response.once('close', () => closed.resolve());
        });
        global.fetch = originalFetch;

        await expect(
          validateBalanceOnly('valid-token', undefined, {
            ...mockEnv,
            KILOCODE_BACKEND_BASE_URL: baseUrl,
          } as Env)
        ).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Failed to verify balance',
        });

        await withDeadline(closed.promise, 1_000);
      });

      it.each(seededShuffle(INJECTED_FAULTS, 0xc10d))(
        'fails closed on locally injected %s fault without hanging',
        async fault => {
          const baseUrl = await startStubServer((_request, response) => {
            injectFault(fault, response);
          });
          global.fetch = originalFetch;

          const outcome = await withDeadline(
            validateBalanceOnly('valid-token', undefined, {
              ...mockEnv,
              KILOCODE_BACKEND_BASE_URL: baseUrl,
            } as Env),
            6_000
          );

          expect(outcome).toEqual({
            success: false,
            status: 500,
            message: 'Failed to verify balance',
          });
        },
        10_000
      );

      it('does not stall when unread non-OK body cancellation never settles', async () => {
        const cancel = vi.fn(() => new Promise<void>(() => {}));
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('unread upstream body'));
          },
          cancel,
        });
        const response = new Response(stream, { status: 429 });
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => response)
        );

        await expect(validateBalanceOnly('valid-token', undefined, mockEnv)).resolves.toEqual({
          success: false,
          status: 500,
          message: 'Failed to verify balance',
        });
        expect(cancel).toHaveBeenCalledTimes(1);
      });
    });

    describe('organization header', () => {
      it('includes X-KiloCode-OrganizationId header when orgId provided', async () => {
        fetchMock.mockResolvedValue({
          ok: true,
          json: async () => ({ balance: 5, isDepleted: false }),
        } as Response);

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
        fetchMock.mockResolvedValue({
          ok: true,
          json: async () => ({ balance: 5, isDepleted: false }),
        } as Response);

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
