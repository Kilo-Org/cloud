import { randomBytes } from 'node:crypto';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import {
  verifyRuntimeProxyAttestation,
  RUNTIME_PROXY_ATTESTATION_HEADER,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import jwt from 'jsonwebtoken';
import type { Env } from './types.js';
import {
  assertKiloModelAvailable,
  buildKiloOverrideValidationUrl,
  clearModelValidationCache,
} from './model-validation.js';
import { parseTraceContext, runWithTraceContext } from './trace.js';

const logRecords = vi.hoisted(() => ({
  entries: [] as { level: 'info' | 'warn' | 'error'; fields: Record<string, unknown> }[],
}));

function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

vi.mock('./logger.js', () => ({
  logger: {
    withFields: (fields: Record<string, unknown>) => ({
      info: () => void logRecords.entries.push({ level: 'info', fields }),
      warn: () => void logRecords.entries.push({ level: 'warn', fields }),
      error: () => void logRecords.entries.push({ level: 'error', fields }),
    }),
  },
}));

describe('model validation', () => {
  const originalFetch = global.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  const officialEnv = {
    KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.test',
    KILOCODE_ORG_ID_OVERRIDE: 'override-org',
  } as unknown as Env;

  beforeEach(() => {
    vi.clearAllMocks();
    clearModelValidationCache();
    logRecords.entries.length = 0;
    fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    global.fetch = originalFetch;
  });

  it('validates the dispatched model using runtime-effective organization context', async () => {
    fetchMock.mockResolvedValue(Response.json({ valid: true }));

    await assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'kilo/anthropic/claude-sonnet',
      originalToken: 'stored-token',
      originalOrganizationId: 'stored-org',
      createdOnPlatform: 'cloud-agent-web',
      procedure: 'start',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.kilo.test/api/organizations/override-org/models/validate');
    expect(init.method).toBe('POST');
    expect(typeof init.body).toBe('string');
    if (typeof init.body !== 'string') throw new Error('Expected JSON request body');
    expect(JSON.parse(init.body)).toEqual({ modelId: 'anthropic/claude-sonnet' });
    const headers = init.headers as Headers;
    expect(headers.get('Authorization')).toBe('Bearer stored-token');
    expect(headers.get('X-KiloCode-OrganizationId')).toBe('override-org');
    expect(headers.get('X-KiloCode-Feature')).toBe('cloud-agent-web');
  });

  it.each<[string, string | undefined]>([
    ['no platform', undefined],
    ['an unrecognized platform', 'custom-client/9.1'],
  ])('falls back to cloud-agent feature attribution for %s', async (_case, createdOnPlatform) => {
    fetchMock.mockResolvedValue(Response.json({ valid: true }));

    await assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      createdOnPlatform,
      procedure: 'start',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Headers;
    expect(headers.get('X-KiloCode-Feature')).toBe('cloud-agent');
  });

  it('falls back feature attribution while preserving a known platform absent from features', async () => {
    fetchMock.mockResolvedValue(Response.json({ valid: false, reason: 'unavailable' }));

    await expect(
      assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'missing/model',
        originalToken: 'stored-token',
        createdOnPlatform: 'vscode',
        procedure: 'send',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Selected model is not available for this cloud agent session',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Headers;
    expect(headers.get('X-KiloCode-Feature')).toBe('cloud-agent');
    expect(logRecords.entries).toEqual([
      {
        level: 'warn',
        fields: expect.objectContaining({
          responseClass: 'unavailable-model',
          createdOnPlatform: 'vscode',
        }),
      },
    ]);
  });

  it('rejects an unavailable selected model as a bad request', async () => {
    fetchMock.mockResolvedValue(Response.json({ valid: false, reason: 'unavailable' }));

    await expect(
      assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'missing/model',
        originalToken: 'stored-token',
        procedure: 'send',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Selected model is not available for this cloud agent session',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each<[string, string | undefined, string]>([
    ['a known platform', 'cli', 'cli'],
    ['no platform', undefined, 'missing'],
    ['unrecognized input', 'kilo-client/9.1 build 42', 'unrecognized'],
  ])(
    'logs the caller platform for %s when the selected model is unavailable',
    async (_case, createdOnPlatform, expectedPlatform) => {
      fetchMock.mockResolvedValue(Response.json({ valid: false, reason: 'unavailable' }));

      await expect(
        assertKiloModelAvailable({
          env: officialEnv,
          submittedModel: 'missing/model',
          originalToken: 'stored-token',
          createdOnPlatform,
          procedure: 'send',
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Selected model is not available for this cloud agent session',
      });

      expect(logRecords.entries).toEqual([
        {
          level: 'warn',
          fields: expect.objectContaining({
            responseClass: 'unavailable-model',
            createdOnPlatform: expectedPlatform,
          }),
        },
      ]);
      expect(JSON.stringify(logRecords.entries)).not.toContain('build 42');
    }
  );

  it('leaves the caller platform out of every other validation log line', async () => {
    fetchMock.mockResolvedValue(Response.json({ valid: true }));

    await assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      createdOnPlatform: 'cli',
      procedure: 'start',
    });

    expect(logRecords.entries).toHaveLength(1);
    expect(logRecords.entries[0]?.fields).not.toHaveProperty('createdOnPlatform');
  });

  it('retries transient validation failures with seeded jittered exponential backoff', async () => {
    vi.useFakeTimers({ now: 1_000 });
    vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
    const callTimes: number[] = [];
    fetchMock
      .mockImplementationOnce(async () => {
        callTimes.push(Date.now());
        throw new Error('catalog unavailable');
      })
      .mockImplementationOnce(async () => {
        callTimes.push(Date.now());
        return new Response(null, { status: 503 });
      })
      .mockImplementationOnce(async () => {
        callTimes.push(Date.now());
        return Response.json({ valid: true });
      });

    const validation = assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      procedure: 'send',
    });
    await vi.runAllTimersAsync();
    await expect(validation).resolves.toBeUndefined();

    expect(callTimes).toHaveLength(3);
    const firstDelayMs = callTimes[1]! - callTimes[0]!;
    const secondDelayMs = callTimes[2]! - callTimes[1]!;
    expect(firstDelayMs).toBeGreaterThanOrEqual(50);
    expect(firstDelayMs).toBeLessThanOrEqual(100);
    expect(secondDelayMs).toBeGreaterThanOrEqual(100);
    expect(secondDelayMs).toBeLessThanOrEqual(200);
  });

  it('attributes fetch timeouts and fetch failures before a successful retry', async () => {
    vi.useFakeTimers({ now: 4_000 });
    vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
    fetchMock
      .mockImplementationOnce(async () => {
        throw new DOMException(
          'timeout for https://api.kilo.test stored-token-value',
          'TimeoutError'
        );
      })
      .mockImplementationOnce(async () => {
        throw new Error('socket failure for https://api.kilo.test stored-token-value');
      })
      .mockResolvedValueOnce(Response.json({ valid: true }));

    const validation = assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token-value',
      procedure: 'send',
    });
    await vi.runAllTimersAsync();
    await expect(validation).resolves.toBeUndefined();

    const diagnostics = logRecords.entries.filter(
      entry => entry.fields.failureCategory !== undefined
    );
    expect(diagnostics).toEqual([
      {
        level: 'warn',
        fields: expect.objectContaining({
          catalogSource: 'official',
          attempt: 1,
          failureCategory: 'fetch-timeout',
        }),
      },
      {
        level: 'warn',
        fields: expect.objectContaining({
          catalogSource: 'official',
          attempt: 2,
          failureCategory: 'fetch-error',
        }),
      },
    ]);
    expect(diagnostics[0]?.fields).not.toHaveProperty('httpStatus');
    expect(diagnostics[1]?.fields).not.toHaveProperty('httpStatus');
    expect(logRecords.entries.at(-1)).toMatchObject({
      level: 'info',
      fields: { responseClass: 'valid', catalogSource: 'official' },
    });
    const serialized = JSON.stringify(logRecords.entries);
    expect(serialized).not.toContain('stored-token-value');
    expect(serialized).not.toContain('api.kilo.test');
    expect(serialized).not.toContain('socket failure');
  });

  it('bounds slow and hanging validation attempts by one overall deadline', async () => {
    vi.useFakeTimers({ now: 10_000 });
    vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
    const startedAt = Date.now();
    fetchMock
      .mockImplementationOnce(
        () =>
          new Promise<Response>((_resolve, reject) => {
            setTimeout(() => reject(new Error('slow catalog failure')), 3_000);
          })
      )
      .mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
            });
          })
      );

    let settled = false;
    let settledAt: number | undefined;
    const failure = assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      procedure: 'send',
    }).then(
      () => {
        settled = true;
        settledAt = Date.now();
        return undefined;
      },
      (error: unknown) => {
        settled = true;
        settledAt = Date.now();
        return error;
      }
    );
    await vi.advanceTimersByTimeAsync(6_000);

    expect(settled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(settledAt).toBeLessThanOrEqual(startedAt + 5_000);
    await expect(failure).resolves.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      cause: { error: 'MODEL_VALIDATION_UNAVAILABLE', retryable: true },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no pending validation timer after an early successful response', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => Response.json({ valid: true }));

    const validation = assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      procedure: 'send',
    });
    await vi.advanceTimersByTimeAsync(0);
    await expect(validation).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('attributes malformed JSON and invalid schema responses before a successful retry', async () => {
    vi.useFakeTimers({ now: 5_000 });
    vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
    fetchMock
      .mockResolvedValueOnce(new Response('sensitive body {not json', { status: 200 }))
      .mockResolvedValueOnce(Response.json({ unexpected: 'sensitive schema value' }))
      .mockResolvedValueOnce(Response.json({ valid: true }));

    const validation = assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      procedure: 'send',
    });
    await vi.runAllTimersAsync();
    await expect(validation).resolves.toBeUndefined();

    expect(logRecords.entries.filter(entry => entry.fields.failureCategory !== undefined)).toEqual([
      {
        level: 'warn',
        fields: expect.objectContaining({
          catalogSource: 'official',
          attempt: 1,
          failureCategory: 'invalid-json',
        }),
      },
      {
        level: 'warn',
        fields: expect.objectContaining({
          catalogSource: 'official',
          attempt: 2,
          failureCategory: 'invalid-schema',
        }),
      },
    ]);
    expect(JSON.stringify(logRecords.entries)).not.toContain('sensitive');
  });

  it('attributes transient and non-transient HTTP statuses across a credential fallback', async () => {
    vi.useFakeTimers({ now: 6_000 });
    vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ valid: true }));

    const validation = assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      originalOrganizationId: 'stored-org',
      procedure: 'send',
    });
    await vi.runAllTimersAsync();
    await expect(validation).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    expect(logRecords.entries.filter(entry => entry.fields.failureCategory !== undefined)).toEqual([
      {
        level: 'warn',
        fields: expect.objectContaining({
          catalogSource: 'official',
          attempt: 1,
          failureCategory: 'http-error',
          httpStatus: 503,
        }),
      },
      {
        level: 'warn',
        fields: expect.objectContaining({
          catalogSource: 'official',
          attempt: 2,
          failureCategory: 'http-error',
          httpStatus: 401,
        }),
      },
    ]);
    expect(logRecords.entries.at(-1)).toMatchObject({
      level: 'info',
      fields: { responseClass: 'valid', catalogSource: 'official' },
    });
  });

  it('attributes cooldown rejections without fetching or logging request context', async () => {
    vi.useFakeTimers({ now: 10_000 });
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { 'Retry-After': '30' } })
    );

    const firstError: unknown = await assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'first/model',
      originalToken: 'stored-token-value',
      procedure: 'send',
    }).catch((error: unknown) => error);
    expect(firstError).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      cause: { error: 'MODEL_VALIDATION_UNAVAILABLE', retryable: true },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logRecords.entries.filter(entry => entry.fields.failureCategory !== undefined)).toEqual([
      {
        level: 'warn',
        fields: expect.objectContaining({
          catalogSource: 'official',
          attempt: 1,
          failureCategory: 'http-error',
          httpStatus: 429,
        }),
      },
    ]);

    logRecords.entries.length = 0;
    const secondError: unknown = await assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'second/model',
      originalToken: 'stored-token-value',
      procedure: 'send',
    }).catch((error: unknown) => error);
    expect(secondError).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      cause: { error: 'MODEL_VALIDATION_UNAVAILABLE', retryable: true },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const diagnostics = logRecords.entries.filter(
      entry => entry.fields.failureCategory !== undefined
    );
    expect(diagnostics).toEqual([
      {
        level: 'warn',
        fields: expect.objectContaining({
          catalogSource: 'official',
          attempt: 1,
          failureCategory: 'cooldown',
        }),
      },
    ]);
    expect(diagnostics[0]?.fields).not.toHaveProperty('httpStatus');
    const serialized = JSON.stringify(logRecords.entries);
    expect(serialized).not.toContain('stored-token-value');
    expect(serialized).not.toContain('override-org');
    expect(serialized).not.toContain('api.kilo.test');
  });

  it('fails closed after exhausting retries for malformed validation responses', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(Response.json({ unexpected: true }));

    const errorPromise = assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      procedure: 'send',
    }).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const error: unknown = await errorPromise;

    expect(error).toBeInstanceOf(TRPCError);
    expect(error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    if (error instanceof TRPCError) {
      expect(error.cause).toMatchObject({
        error: 'MODEL_VALIDATION_UNAVAILABLE',
        retryable: true,
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries a rate-limited validation response', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ valid: true }));

    const validation = assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      procedure: 'send',
    });
    await vi.runAllTimersAsync();

    await expect(validation).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  describe('fault-injected retry and rate-limit resilience', () => {
    it('retries injected timeout and 502 faults without recording a cooldown', async () => {
      vi.useFakeTimers({ now: 2_000 });
      vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(1337));
      const callTimes: number[] = [];
      fetchMock
        .mockImplementationOnce(async () => {
          callTimes.push(Date.now());
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        })
        .mockImplementationOnce(async () => {
          callTimes.push(Date.now());
          return new Response(null, { status: 502, headers: { 'Retry-After': '120' } });
        })
        .mockImplementationOnce(async () => {
          callTimes.push(Date.now());
          return Response.json({ valid: true });
        });

      const validation = assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'available/model',
        originalToken: 'stored-token',
        procedure: 'send',
      });
      await vi.runAllTimersAsync();
      await expect(validation).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledTimes(3);
      const firstCall = fetchMock.mock.calls[0] as [string, RequestInit] | undefined;
      expect(firstCall?.[1].signal).toBeInstanceOf(AbortSignal);
      expect(callTimes).toHaveLength(3);
      const firstDelayMs = callTimes[1]! - callTimes[0]!;
      const secondDelayMs = callTimes[2]! - callTimes[1]!;
      expect(firstDelayMs).toBeGreaterThanOrEqual(50);
      expect(firstDelayMs).toBeLessThanOrEqual(100);
      expect(secondDelayMs).toBeGreaterThanOrEqual(100);
      expect(secondDelayMs).toBeLessThanOrEqual(200);

      fetchMock.mockImplementation(async () => Response.json({ valid: true }));
      await expect(
        assertKiloModelAvailable({
          env: officialEnv,
          submittedModel: 'another/model',
          originalToken: 'stored-token',
          procedure: 'send',
        })
      ).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('retries truncated validation bodies and fails closed', async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(2026));
      fetchMock.mockImplementation(
        async () =>
          new Response('{"valid":tr', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
      );

      const errorPromise = assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'available/model',
        originalToken: 'stored-token',
        procedure: 'send',
      }).catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      const error: unknown = await errorPromise;

      expect(error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        cause: { error: 'MODEL_VALIDATION_UNAVAILABLE', retryable: true },
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('honors Retry-After delta-seconds and applies bounded positive jitter', async () => {
      vi.useFakeTimers({ now: 10_000 });
      vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
      const callTimes: number[] = [];
      fetchMock
        .mockImplementationOnce(async () => {
          callTimes.push(Date.now());
          return new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
        })
        .mockImplementationOnce(async () => {
          callTimes.push(Date.now());
          return Response.json({ valid: true });
        });

      const validation = assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'available/model',
        originalToken: 'stored-token',
        procedure: 'send',
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.runAllTimersAsync();
      await expect(validation).resolves.toBeUndefined();

      expect(callTimes).toHaveLength(2);
      const delayMs = callTimes[1]! - callTimes[0]!;
      expect(delayMs).toBeGreaterThan(1_000);
      expect(delayMs).toBeLessThanOrEqual(1_100);
    });

    it('honors an RFC 9110 IMF-fixdate Retry-After header', async () => {
      const now = Date.UTC(2026, 0, 1, 12, 0, 0);
      vi.useFakeTimers({ now });
      vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
      const callTimes: number[] = [];
      fetchMock
        .mockImplementationOnce(async () => {
          callTimes.push(Date.now());
          return new Response(null, {
            status: 429,
            headers: { 'Retry-After': new Date(now + 2_000).toUTCString() },
          });
        })
        .mockImplementationOnce(async () => {
          callTimes.push(Date.now());
          return Response.json({ valid: true });
        });

      const validation = assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'available/model',
        originalToken: 'stored-token',
        procedure: 'send',
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.runAllTimersAsync();
      await expect(validation).resolves.toBeUndefined();

      expect(callTimes).toHaveLength(2);
      const delayMs = callTimes[1]! - callTimes[0]!;
      expect(delayMs).toBeGreaterThan(2_000);
      expect(delayMs).toBeLessThanOrEqual(2_100);
    });

    it.each(['120', '999999999999999999999999999999'])(
      'fails fast on oversized Retry-After (%s), clamps its cooldown to 30s, and recovers',
      async retryAfter => {
        vi.useFakeTimers({ now: 20_000 });
        vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
        fetchMock
          .mockResolvedValueOnce(
            new Response(null, { status: 429, headers: { 'Retry-After': retryAfter } })
          )
          .mockImplementationOnce(async () => Response.json({ valid: true }));

        let leadSettled = false;
        const lead = assertKiloModelAvailable({
          env: officialEnv,
          submittedModel: 'lead/model',
          originalToken: 'stored-token',
          procedure: 'send',
        }).then(
          () => {
            leadSettled = true;
            return undefined;
          },
          (error: unknown) => {
            leadSettled = true;
            return error;
          }
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(leadSettled).toBe(true);
        await expect(lead).resolves.toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          cause: { error: 'MODEL_VALIDATION_UNAVAILABLE', retryable: true },
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(29_999);
        await expect(
          assertKiloModelAvailable({
            env: officialEnv,
            submittedModel: 'cooling/model',
            originalToken: 'stored-token',
            procedure: 'send',
          })
        ).rejects.toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          cause: { error: 'MODEL_VALIDATION_UNAVAILABLE', retryable: true },
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        await expect(
          assertKiloModelAvailable({
            env: officialEnv,
            submittedModel: 'recovered/model',
            originalToken: 'stored-token',
            procedure: 'send',
          })
        ).resolves.toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(2);
      }
    );

    it.each([
      '+5',
      '-1',
      '1.5',
      'soon',
      '2026-01-01T00:00:00Z',
      'Tue, 31 Feb 2026 00:00:00 GMT',
      'Thu, 01 Jan 2026 24:00:00 GMT',
      'Thu, 01 Jan 2026 12:60:00 GMT',
      'Thu, 01 Jan 2026 12:00:60 GMT',
    ])(
      'ignores malformed Retry-After %s and retries with bounded jittered backoff',
      async retryAfter => {
        vi.useFakeTimers({ now: Date.UTC(2025, 11, 31, 23, 59, 0) });
        vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
        const callTimes: number[] = [];
        fetchMock
          .mockImplementationOnce(async () => {
            callTimes.push(Date.now());
            return new Response(null, { status: 429, headers: { 'Retry-After': retryAfter } });
          })
          .mockImplementationOnce(async () => {
            callTimes.push(Date.now());
            return Response.json({ valid: true });
          });

        const validation = assertKiloModelAvailable({
          env: officialEnv,
          submittedModel: 'available/model',
          originalToken: 'stored-token',
          procedure: 'send',
        });
        await vi.runAllTimersAsync();
        await expect(validation).resolves.toBeUndefined();

        expect(callTimes).toHaveLength(2);
        const delayMs = callTimes[1]! - callTimes[0]!;
        expect(delayMs).toBeGreaterThanOrEqual(50);
        expect(delayMs).toBeLessThanOrEqual(100);
      }
    );

    it('ignores malformed 503 Retry-After and does not record a cooldown', async () => {
      vi.useFakeTimers({ now: 5_000 });
      vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
      fetchMock
        .mockResolvedValueOnce(
          new Response(null, { status: 503, headers: { 'Retry-After': 'not-a-date' } })
        )
        .mockResolvedValueOnce(Response.json({ valid: true }))
        .mockResolvedValueOnce(Response.json({ valid: true }));

      const first = assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'first/model',
        originalToken: 'stored-token',
        procedure: 'send',
      });
      await vi.runAllTimersAsync();
      await expect(first).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await expect(
        assertKiloModelAvailable({
          env: officialEnv,
          submittedModel: 'second/model',
          originalToken: 'stored-token',
          procedure: 'send',
        })
      ).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('honors a 503 Retry-After and sheds uncached callers during its cooldown', async () => {
      vi.useFakeTimers({ now: 5_000 });
      vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
      const callTimes: number[] = [];
      fetchMock
        .mockImplementationOnce(async () => {
          callTimes.push(Date.now());
          return new Response(null, { status: 503, headers: { 'Retry-After': '1' } });
        })
        .mockImplementationOnce(async () => {
          callTimes.push(Date.now());
          return Response.json({ valid: true });
        });

      const validation = assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'lead/model',
        originalToken: 'stored-token',
        procedure: 'send',
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await expect(
        assertKiloModelAvailable({
          env: officialEnv,
          submittedModel: 'storm/model',
          originalToken: 'stored-token',
          procedure: 'send',
        })
      ).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        cause: { error: 'MODEL_VALIDATION_UNAVAILABLE', retryable: true },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await vi.runAllTimersAsync();
      await expect(validation).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(callTimes).toHaveLength(2);
      const delayMs = callTimes[1]! - callTimes[0]!;
      expect(delayMs).toBeGreaterThan(1_000);
      expect(delayMs).toBeLessThanOrEqual(1_100);
    });

    it('sheds concurrent 429 callers during a cooldown and recovers after expiry', async () => {
      vi.useFakeTimers({ now: 20_000 });
      vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
      fetchMock
        .mockResolvedValueOnce(
          new Response(null, { status: 429, headers: { 'Retry-After': '30' } })
        )
        .mockImplementation(async () => Response.json({ valid: true }));

      const lead = assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'lead/model',
        originalToken: 'stored-token',
        procedure: 'send',
      }).then(
        () => undefined,
        (error: unknown) => error
      );
      await vi.runAllTimersAsync();
      await expect(lead).resolves.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        cause: { error: 'MODEL_VALIDATION_UNAVAILABLE', retryable: true },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const stormResults = await Promise.all(
        Array.from({ length: 25 }, (_, index) =>
          assertKiloModelAvailable({
            env: officialEnv,
            submittedModel: `storm/model-${index}`,
            originalToken: 'stored-token',
            procedure: 'send',
          }).then(
            () => undefined,
            (error: unknown) => error
          )
        )
      );
      for (const result of stormResults) {
        expect(result).toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          cause: { error: 'MODEL_VALIDATION_UNAVAILABLE', retryable: true },
        });
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(29_999);
      await expect(
        assertKiloModelAvailable({
          env: officialEnv,
          submittedModel: 'still-cooling/model',
          originalToken: 'stored-token',
          procedure: 'send',
        })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      await expect(
        assertKiloModelAvailable({
          env: officialEnv,
          submittedModel: 'recovered/model',
          originalToken: 'stored-token',
          procedure: 'send',
        })
      ).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('bails woken retries when another caller records a newer cooldown', async () => {
      vi.useFakeTimers({ now: 30_000 });
      vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
      const pendingResponses: Array<(response: Response) => void> = [];
      fetchMock.mockImplementation(
        () =>
          new Promise<Response>(resolve => {
            pendingResponses.push(resolve);
          })
      );

      const firstError = assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'first/model',
        originalToken: 'stored-token',
        procedure: 'send',
      }).then(
        () => undefined,
        (error: unknown) => error
      );
      const secondError = assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'second/model',
        originalToken: 'stored-token',
        procedure: 'send',
      }).then(
        () => undefined,
        (error: unknown) => error
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(pendingResponses).toHaveLength(2);

      pendingResponses[0]!(new Response(null, { status: 429, headers: { 'Retry-After': '1' } }));
      await vi.advanceTimersByTimeAsync(100);
      expect(pendingResponses).toHaveLength(2);

      pendingResponses[1]!(new Response(null, { status: 429, headers: { 'Retry-After': '2' } }));
      await vi.advanceTimersByTimeAsync(0);
      expect(pendingResponses).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(1_000);
      await expect(firstError).resolves.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        cause: { error: 'MODEL_VALIDATION_UNAVAILABLE', retryable: true },
      });
      expect(pendingResponses).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(1_100);
      expect(pendingResponses).toHaveLength(3);
      pendingResponses[2]!(Response.json({ valid: true }));
      await vi.advanceTimersByTimeAsync(0);
      await expect(secondError).resolves.toBeUndefined();
      expect(pendingResponses).toHaveLength(3);
    });

    it('serves cached valid results before checking rate-limit cooldowns', async () => {
      fetchMock
        .mockResolvedValueOnce(Response.json({ valid: true }))
        .mockResolvedValueOnce(
          new Response(null, { status: 429, headers: { 'Retry-After': '30' } })
        );

      const cachedInput = {
        env: officialEnv,
        submittedModel: 'cached/model',
        originalToken: 'stored-token',
        procedure: 'start',
      };
      await assertKiloModelAvailable(cachedInput);
      await expect(
        assertKiloModelAvailable({ ...cachedInput, submittedModel: 'rate-limited/model' })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      await expect(assertKiloModelAvailable(cachedInput)).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('clears recorded rate-limit cooldowns with the validation cache', async () => {
      vi.useFakeTimers({ now: 1_000 });
      fetchMock
        .mockResolvedValueOnce(
          new Response(null, { status: 429, headers: { 'Retry-After': '30' } })
        )
        .mockImplementationOnce(async () => Response.json({ valid: true }));

      const failed = assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'first/model',
        originalToken: 'stored-token',
        procedure: 'send',
      }).then(
        () => undefined,
        (error: unknown) => error
      );
      await vi.runAllTimersAsync();
      await expect(failed).resolves.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      clearModelValidationCache();
      const recovered = assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'second/model',
        originalToken: 'stored-token',
        procedure: 'send',
      }).then(
        () => undefined,
        (error: unknown) => error
      );
      await vi.runAllTimersAsync();
      await expect(recovered).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('bounds recorded rate-limit cooldowns and evicts the oldest endpoint', async () => {
      vi.useFakeTimers({ now: 50_000 });
      fetchMock.mockImplementation(
        async () => new Response(null, { status: 429, headers: { 'Retry-After': '30' } })
      );

      for (let index = 0; index <= 500; index += 1) {
        const failure = assertKiloModelAvailable({
          env: { KILO_OPENROUTER_BASE: `https://catalog-${index}.test/api` } as Env,
          submittedModel: 'available/model',
          procedure: 'send',
        }).then(
          () => undefined,
          (error: unknown) => error
        );
        await vi.runAllTimersAsync();
        await expect(failure).resolves.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
        expect(fetchMock).toHaveBeenCalledTimes(index + 1);
      }

      fetchMock.mockImplementationOnce(async () => Response.json({ valid: true }));
      const recovered = assertKiloModelAvailable({
        env: { KILO_OPENROUTER_BASE: 'https://catalog-0.test/api' } as Env,
        submittedModel: 'available/model',
        procedure: 'send',
      }).then(
        () => undefined,
        (error: unknown) => error
      );
      await vi.runAllTimersAsync();
      await expect(recovered).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(502);

      const stillCooling = assertKiloModelAvailable({
        env: { KILO_OPENROUTER_BASE: 'https://catalog-500.test/api' } as Env,
        submittedModel: 'available/model',
        procedure: 'send',
      }).then(
        () => undefined,
        (error: unknown) => error
      );
      await vi.runAllTimersAsync();
      await expect(stillCooling).resolves.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      expect(fetchMock).toHaveBeenCalledTimes(502);
    });

    it('keeps non-rate-limited 5xx retries jittered without recording a cooldown', async () => {
      vi.useFakeTimers({ now: 2_000 });
      vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(1337));
      fetchMock
        .mockResolvedValueOnce(new Response(null, { status: 502 }))
        .mockResolvedValueOnce(
          new Response(null, { status: 502, headers: { 'Retry-After': '30' } })
        )
        .mockResolvedValueOnce(new Response(null, { status: 502 }))
        .mockImplementationOnce(async () => Response.json({ valid: true }));

      const failed = assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'first/model',
        originalToken: 'stored-token',
        procedure: 'send',
      }).then(
        () => undefined,
        (error: unknown) => error
      );
      await vi.runAllTimersAsync();
      await expect(failed).resolves.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      expect(fetchMock).toHaveBeenCalledTimes(3);

      const next = assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'second/model',
        originalToken: 'stored-token',
        procedure: 'send',
      }).then(
        () => undefined,
        (error: unknown) => error
      );
      await vi.runAllTimersAsync();
      await expect(next).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });
  });

  it('does not retry a definitive client error', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 400 }));

    await expect(
      assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'available/model',
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('skips personal official validation when the validation route is not deployed yet', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));

    await assertKiloModelAvailable({
      env: { KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.test' } as Env,
      submittedModel: 'available/model',
      procedure: 'send',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.kilo.test/api/openrouter/models/validate'
    );
  });

  it('skips organization official validation when the validation route is not deployed yet', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));

    await assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      procedure: 'send',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.kilo.test/api/organizations/override-org/models/validate'
    );
  });

  it('fails closed when an override endpoint returns 404', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));

    await expect(
      assertKiloModelAvailable({
        env: { KILO_OPENROUTER_BASE: 'http://localhost:8811/api' } as Env,
        submittedModel: 'available/model',
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries an unauthorized scoped validation against the public catalog', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ valid: true }));

    await assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      originalOrganizationId: 'stored-org',
      procedure: 'send',
    });

    const [fallbackUrl, fallbackInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(fallbackUrl).toBe('https://api.kilo.test/api/openrouter/models/validate');
    const fallbackHeaders = fallbackInit.headers as Headers;
    expect(fallbackHeaders.get('Authorization')).toBeNull();
    expect(fallbackHeaders.get('X-KiloCode-OrganizationId')).toBeNull();
  });

  it('retries an unauthorized override validation endpoint against official public validation', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ valid: true }));

    await assertKiloModelAvailable({
      env: {
        KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.test',
        KILO_OPENROUTER_BASE: 'http://localhost:8811/api',
      } as Env,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      procedure: 'send',
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://localhost:8811/api/openrouter/models/validate'
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'https://api.kilo.test/api/openrouter/models/validate'
    );
  });

  it('uses a token-selected validation endpoint when runtime credentials encode a URL', async () => {
    const routedToken = 'http://localhost:9911/api/openrouter:routed-token';
    fetchMock.mockResolvedValue(Response.json({ valid: true }));

    await assertKiloModelAvailable({
      env: { KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.test' } as Env,
      submittedModel: 'available/model',
      originalToken: routedToken,
      procedure: 'start',
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://localhost:9911/api/openrouter/models/validate'
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ modelId: 'available/model' }),
    });
  });

  it('fails closed when an override validation endpoint returns a malformed response', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(Response.json({ unexpected: true }));

    const validation = assertKiloModelAvailable({
      env: { KILO_OPENROUTER_BASE: 'http://localhost:8811/api' } as Env,
      submittedModel: 'available/model',
      procedure: 'start',
    }).catch((error: unknown) => error);
    await vi.runAllTimersAsync();

    await expect(validation).resolves.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('caches valid validation results for repeated checks', async () => {
    fetchMock.mockImplementation(() => Response.json({ valid: true }));
    const input = {
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      createdOnPlatform: 'cli',
      procedure: 'start',
    };

    await assertKiloModelAvailable(input);
    await assertKiloModelAvailable(input);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each<[string, string | undefined]>([
    ['no platform', undefined],
    ['an unrecognized platform', 'custom-client/9.1'],
    ['a known platform absent from features', 'vscode'],
    ['an explicit cloud-agent platform', 'cloud-agent'],
  ])(
    'shares one cached validation result for %s with cloud-agent feature attribution',
    async (_case, createdOnPlatform) => {
      fetchMock.mockImplementation(() => Response.json({ valid: true }));
      const input = {
        env: officialEnv,
        submittedModel: 'available/model',
        originalToken: 'stored-token',
        procedure: 'start',
      };

      await assertKiloModelAvailable({ ...input, createdOnPlatform });
      await assertKiloModelAvailable({ ...input, createdOnPlatform: 'cloud-agent' });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect((init.headers as Headers).get('X-KiloCode-Feature')).toBe('cloud-agent');
    }
  );

  it('isolates cached validation results between distinct recognized features', async () => {
    fetchMock.mockImplementation(() => Response.json({ valid: true }));
    const input = {
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      procedure: 'start',
    };

    await assertKiloModelAvailable({ ...input, createdOnPlatform: 'cloud-agent' });
    await assertKiloModelAvailable({ ...input, createdOnPlatform: 'cloud-agent-web' });
    await assertKiloModelAvailable({ ...input, createdOnPlatform: 'cli' });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(
      fetchMock.mock.calls.map(([, init]) =>
        ((init as RequestInit).headers as Headers).get('X-KiloCode-Feature')
      )
    ).toEqual(['cloud-agent', 'cloud-agent-web', 'cli']);
  });

  it('shares a cached validation result across normalized variants of one feature', async () => {
    fetchMock.mockImplementation(() => Response.json({ valid: true }));
    const input = {
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      procedure: 'start',
    };

    await assertKiloModelAvailable({ ...input, createdOnPlatform: ' CLI ' });
    await assertKiloModelAvailable({ ...input, createdOnPlatform: 'cli' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each<[string, string, string]>([
    [' CLI ', '\tCli\n', 'cli'],
    ['  Cloud-Agent-Web  ', 'CLOUD-AGENT-WEB', 'cloud-agent-web'],
  ])(
    'dispatches the normalized feature header and shares cache across variants of %s',
    async (firstVariant, secondVariant, expectedFeature) => {
      fetchMock.mockImplementation(() => Response.json({ valid: true }));
      const input = {
        env: officialEnv,
        submittedModel: 'available/model',
        originalToken: 'stored-token',
        procedure: 'start',
      };

      await assertKiloModelAvailable({ ...input, createdOnPlatform: firstVariant });
      await assertKiloModelAvailable({ ...input, createdOnPlatform: secondVariant });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect((init.headers as Headers).get('X-KiloCode-Feature')).toBe(expectedFeature);
    }
  );

  it('falls back to cloud-agent for whitespace-only platform inputs and shares its cache', async () => {
    fetchMock.mockImplementation(() => Response.json({ valid: true }));
    const input = {
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      procedure: 'start',
    };

    await assertKiloModelAvailable({ ...input, createdOnPlatform: '   ' });
    await assertKiloModelAvailable({ ...input, createdOnPlatform: 'cloud-agent' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Headers).get('X-KiloCode-Feature')).toBe('cloud-agent');
  });

  it('dispatches the normalized feature header on scoped and anonymous fallback requests', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ valid: true }));

    await assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      originalOrganizationId: 'stored-org',
      createdOnPlatform: '  Cloud-Agent-Web  ',
      procedure: 'send',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const scopedHeaders = (fetchMock.mock.calls[0] as [string, RequestInit])[1].headers as Headers;
    const fallbackHeaders = (fetchMock.mock.calls[1] as [string, RequestInit])[1]
      .headers as Headers;
    expect(scopedHeaders.get('X-KiloCode-Feature')).toBe('cloud-agent-web');
    expect(fallbackHeaders.get('X-KiloCode-Feature')).toBe('cloud-agent-web');
  });

  it('isolates cached validation results by credential and organization', async () => {
    fetchMock.mockImplementation(() => Response.json({ valid: true }));

    await assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'token-a',
      procedure: 'start',
    });
    await assertKiloModelAvailable({
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'token-b',
      procedure: 'start',
    });
    await assertKiloModelAvailable({
      env: { KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.test' } as Env,
      submittedModel: 'available/model',
      originalToken: 'token-a',
      originalOrganizationId: 'other-org',
      procedure: 'start',
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not cache unavailable model results', async () => {
    fetchMock.mockImplementation(() => Response.json({ valid: false, reason: 'unavailable' }));
    const input = {
      env: officialEnv,
      submittedModel: 'missing/model',
      originalToken: 'stored-token',
      procedure: 'send',
    };

    await expect(assertKiloModelAvailable(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(assertKiloModelAvailable(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('expires cached validation results after the TTL', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(() => Response.json({ valid: true }));
    const input = {
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      procedure: 'start',
    };

    await assertKiloModelAvailable(input);
    await assertKiloModelAvailable(input);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60_001);
    await assertKiloModelAvailable(input);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used cache entry when bounded', async () => {
    fetchMock.mockImplementation(() => Response.json({ valid: true }));
    const input = {
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      procedure: 'start',
    };

    for (let index = 0; index < 500; index += 1) {
      await assertKiloModelAvailable({ ...input, submittedModel: `model-${index}` });
    }
    await assertKiloModelAvailable({ ...input, submittedModel: 'model-0' });
    expect(fetchMock).toHaveBeenCalledTimes(500);

    await assertKiloModelAvailable({ ...input, submittedModel: 'model-500' });
    await assertKiloModelAvailable({ ...input, submittedModel: 'model-0' });
    expect(fetchMock).toHaveBeenCalledTimes(501);

    await assertKiloModelAvailable({ ...input, submittedModel: 'model-1' });
    expect(fetchMock).toHaveBeenCalledTimes(502);
  });

  it('refetches validation results after explicit cache invalidation', async () => {
    fetchMock.mockImplementation(() => Response.json({ valid: true }));
    const input = {
      env: officialEnv,
      submittedModel: 'available/model',
      originalToken: 'stored-token',
      procedure: 'start',
    };

    await assertKiloModelAvailable(input);
    clearModelValidationCache();
    await assertKiloModelAvailable(input);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('cancels unread response bodies on non-OK validation responses', async () => {
    const body = new ReadableStream();
    const cancelSpy = vi.spyOn(body, 'cancel');
    fetchMock.mockResolvedValue(new Response(body, { status: 400 }));

    await expect(
      assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'available/model',
        originalToken: 'stored-token',
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('calls the organization-scoped override validation endpoint', async () => {
    fetchMock.mockResolvedValue(Response.json({ valid: true }));

    await assertKiloModelAvailable({
      env: { KILO_OPENROUTER_BASE: 'http://localhost:8811/api' } as Env,
      submittedModel: 'image/model',
      originalOrganizationId: 'org-1',
      procedure: 'start',
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://localhost:8811/api/organizations/org-1/models/validate'
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ modelId: 'image/model' }),
    });
  });

  describe('trace context propagation', () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const tracestate = 'congo=t61rcWkgMzE';

    function withRequestTrace(headers: Record<string, string>) {
      return runWithTraceContext(parseTraceContext(new Headers(headers)), () =>
        assertKiloModelAvailable({
          env: officialEnv,
          submittedModel: 'available/model',
          originalToken: 'stored-token',
          originalOrganizationId: 'stored-org',
          procedure: 'send',
        })
      );
    }

    it('propagates traceparent/tracestate on retries and credential fallback with traceId logs', async () => {
      vi.useFakeTimers({ now: 7_000 });
      vi.spyOn(Math, 'random').mockImplementation(createSeededRandom(42));
      fetchMock
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(Response.json({ valid: true }));

      const validation = withRequestTrace({ traceparent, tracestate });
      await vi.runAllTimersAsync();
      await expect(validation).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledTimes(3);
      for (const [, init] of fetchMock.mock.calls as [string, RequestInit][]) {
        const headers = init.headers as Headers;
        expect(headers.get('traceparent')).toBe(traceparent);
        expect(headers.get('tracestate')).toBe(tracestate);
      }
      expect(logRecords.entries.length).toBeGreaterThan(0);
      for (const entry of logRecords.entries) {
        expect(entry.fields).toMatchObject({ traceId });
      }
      expect(JSON.stringify(logRecords.entries)).not.toContain(tracestate);
    });

    it('drops traceparent and tracestate on a malformed traceparent and omits traceId', async () => {
      fetchMock.mockResolvedValue(Response.json({ valid: true }));

      await withRequestTrace({
        traceparent: 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        tracestate,
      });

      const headers = fetchMock.mock.calls[0]?.[1]?.headers as Headers;
      expect(headers.has('traceparent')).toBe(false);
      expect(headers.has('tracestate')).toBe(false);
      for (const entry of logRecords.entries) {
        expect(entry.fields).not.toHaveProperty('traceId');
      }
    });

    it('drops only an oversized tracestate while preserving traceparent and traceId', async () => {
      fetchMock.mockResolvedValue(Response.json({ valid: false, reason: 'unavailable' }));

      await expect(
        withRequestTrace({ traceparent, tracestate: 'a'.repeat(513) })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });

      const headers = fetchMock.mock.calls[0]?.[1]?.headers as Headers;
      expect(headers.get('traceparent')).toBe(traceparent);
      expect(headers.has('tracestate')).toBe(false);
      for (const entry of logRecords.entries) {
        expect(entry.fields).toMatchObject({ traceId });
      }
    });

    it('omits trace headers and traceId when no ambient trace context exists', async () => {
      fetchMock.mockResolvedValue(Response.json({ valid: true }));

      await assertKiloModelAvailable({
        env: officialEnv,
        submittedModel: 'available/model',
        originalToken: 'stored-token',
        procedure: 'send',
      });

      const headers = fetchMock.mock.calls[0]?.[1]?.headers as Headers;
      expect(headers.has('traceparent')).toBe(false);
      expect(headers.has('tracestate')).toBe(false);
      for (const entry of logRecords.entries) {
        expect(entry.fields).not.toHaveProperty('traceId');
      }
    });
  });
});

describe('buildKiloOverrideValidationUrl', () => {
  it('matches Kilo personal and organization URL normalization', () => {
    expect(buildKiloOverrideValidationUrl('http://localhost:8811/api/', undefined)).toBe(
      'http://localhost:8811/api/openrouter/models/validate'
    );
    expect(buildKiloOverrideValidationUrl('http://localhost:8811/api/openrouter', undefined)).toBe(
      'http://localhost:8811/api/openrouter/models/validate'
    );
    expect(buildKiloOverrideValidationUrl('http://localhost:8811/api', 'org-1')).toBe(
      'http://localhost:8811/api/organizations/org-1/models/validate'
    );
    expect(buildKiloOverrideValidationUrl('http://localhost:8811/api', 'org/a?b=c')).toBe(
      'http://localhost:8811/api/organizations/org%2Fa%3Fb%3Dc/models/validate'
    );
    expect(buildKiloOverrideValidationUrl('http://localhost:8811', 'org/a?b=c')).toBe(
      'http://localhost:8811/api/organizations/org%2Fa%3Fb%3Dc/models/validate'
    );
    expect(
      buildKiloOverrideValidationUrl('http://localhost:8811/api/organizations/org-1', 'org-1')
    ).toBe('http://localhost:8811/api/organizations/org-1/models/validate');
  });
});

describe('modern model validation trust boundary', () => {
  const secret = randomBytes(32).toString('hex');
  const env = { KILOCODE_BACKEND_BASE_URL: 'https://backend.test', NEXTAUTH_SECRET: secret };
  const authorizationId = '11111111-1111-4111-8111-111111111111';
  async function token(
    options: {
      secret?: string;
      audience?: string;
      organizationId?: string;
      expiresInSeconds?: number;
    } = {}
  ) {
    return (
      await signModernKiloToken({
        userId: 'oauth/test',
        secret: options.secret ?? secret,
        expiresInSeconds: options.expiresInSeconds ?? 3600,
        audience: options.audience ?? ['kilo-api', 'kilo-gateway'],
        tokenPurpose: 'delegated-workload',
        credentialExchange: false,
        extra: {
          organizationId: options.organizationId,
          runtimeAuthorization: {
            id: authorizationId,
            resourceKind: 'cloud-agent-next',
            resourceId: 'session-1',
          },
        },
      })
    ).token;
  }
  afterEach(() => {
    clearModelValidationCache();
    vi.restoreAllMocks();
  });

  it('reuses a cached runtime validation for a rotated authorization with the same identity', async () => {
    const first = await token({ expiresInSeconds: 3600 });
    const rotated = await token({ expiresInSeconds: 3601 });
    expect(rotated).not.toBe(first);
    const fetchMock = vi
      .spyOn(global, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json({ valid: true })));

    await assertKiloModelAvailable({
      env,
      submittedModel: 'private/model',
      originalToken: first,
      procedure: 'send',
    });
    await assertKiloModelAvailable({
      env,
      submittedModel: 'private/model',
      originalToken: rotated,
      procedure: 'send',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects forged authorizations claiming a cached identity without evicting verified digests', async () => {
    const bearer = await token();
    const forged = await token({ secret: randomBytes(32).toString('hex'), expiresInSeconds: 3602 });
    const fetchMock = vi
      .spyOn(global, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json({ valid: true })));

    await assertKiloModelAvailable({
      env,
      submittedModel: 'private/model',
      originalToken: bearer,
      procedure: 'send',
    });
    await expect(
      assertKiloModelAvailable({
        env,
        submittedModel: 'private/model',
        originalToken: forged,
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      assertKiloModelAvailable({
        env: { KILOCODE_BACKEND_BASE_URL: 'https://backend.test' },
        submittedModel: 'private/model',
        originalToken: bearer,
        procedure: 'send',
      })
    ).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('bounds verified runtime authorization digests per cached entry to four entries', async () => {
    const bearers = await Promise.all(
      [0, 1, 2, 3, 4].map(index => token({ expiresInSeconds: 3600 + index }))
    );
    const fetchMock = vi
      .spyOn(global, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json({ valid: true })));

    for (const bearer of bearers) {
      await assertKiloModelAvailable({
        env,
        submittedModel: 'private/model',
        originalToken: bearer,
        procedure: 'send',
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const secretlessEnv = { KILOCODE_BACKEND_BASE_URL: 'https://backend.test' };
    await expect(
      assertKiloModelAvailable({
        env: secretlessEnv,
        submittedModel: 'private/model',
        originalToken: bearers[0],
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      assertKiloModelAvailable({
        env: secretlessEnv,
        submittedModel: 'private/model',
        originalToken: bearers[1],
        procedure: 'send',
      })
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps malformed runtime authorizations on the raw-digest path and rejects them', async () => {
    const malformed = jwt.sign(
      {
        version: 1,
        kiloUserId: 'oauth/test',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
        aud: ['kilo-api', 'kilo-gateway'],
        tokenPurpose: 'delegated-workload',
        credentialExchange: false,
        runtimeAuthorization: {
          id: 'not-a-uuid',
          resourceKind: 'cloud-agent-next',
          resourceId: '',
        },
      },
      secret
    );
    const fetchMock = vi
      .spyOn(global, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json({ valid: true })));

    await expect(
      assertKiloModelAvailable({
        env,
        submittedModel: 'private/model',
        originalToken: malformed,
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('serves cached runtime-token validations without rereading the signing secret', async () => {
    const bearer = await token();
    let secretReads = 0;
    const countingEnv = {
      KILOCODE_BACKEND_BASE_URL: 'https://backend.test',
      get NEXTAUTH_SECRET() {
        secretReads += 1;
        return secret;
      },
    };
    const fetchMock = vi
      .spyOn(global, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json({ valid: true })));
    const input = {
      env: countingEnv,
      submittedModel: 'private/model',
      originalToken: bearer,
      procedure: 'send',
    };

    await assertKiloModelAvailable(input);
    expect(secretReads).toBe(1);
    await assertKiloModelAvailable(input);
    await assertKiloModelAvailable({
      ...input,
      env: { KILOCODE_BACKEND_BASE_URL: 'https://backend.test' },
    });

    expect(secretReads).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('revalidates runtime attestation after explicit cache invalidation', async () => {
    const bearer = await token();
    const fetchMock = vi
      .spyOn(global, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json({ valid: true })));
    const input = {
      env,
      submittedModel: 'private/model',
      originalToken: bearer,
      procedure: 'send',
    };

    await assertKiloModelAvailable(input);
    clearModelValidationCache();
    await expect(
      assertKiloModelAvailable({
        ...input,
        env: { KILOCODE_BACKEND_BASE_URL: 'https://backend.test' },
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 'org-1'])(
    'issues a bearer-bound proof for the intended audience (%s)',
    async organizationId => {
      const bearer = await token({ organizationId });
      const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ valid: true }));
      await assertKiloModelAvailable({
        env: { ...env, KILO_OPENROUTER_BASE: `${env.KILOCODE_BACKEND_BASE_URL}/api/openrouter` },
        submittedModel: 'private/model',
        originalToken: bearer,
        originalOrganizationId: organizationId,
        procedure: 'send',
      });
      const init = fetchMock.mock.calls[0][1];
      expect(fetchMock.mock.calls[0][0]).toBe(
        organizationId
          ? `${env.KILOCODE_BACKEND_BASE_URL}/api/organizations/${organizationId}/models/validate`
          : `${env.KILOCODE_BACKEND_BASE_URL}/api/openrouter/models/validate`
      );
      const headers = new Headers(init?.headers);
      expect(init?.redirect).toBe('manual');
      expect(
        await verifyRuntimeProxyAttestation({
          secret,
          audience: organizationId ? 'kilo-api' : 'kilo-gateway',
          userId: 'oauth/test',
          authorizationId,
          resourceId: 'session-1',
          bearer,
          value: headers.get(RUNTIME_PROXY_ATTESTATION_HEADER),
        })
      ).toBe(true);
    }
  );

  it.each([
    'missing-secret',
    'bad-signature',
    'wrong-audience',
    'foreign-organization',
    'override',
    'encoded-url',
  ])('rejects %s before sending credentials', async scenario => {
    let bearer = await token({
      secret: scenario === 'bad-signature' ? 'foreign-secret' : undefined,
      audience: scenario === 'wrong-audience' ? 'session-ingest' : undefined,
    });
    if (scenario === 'encoded-url') bearer = `https://evil.test/api/openrouter:${bearer}`;
    const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ valid: true }));
    await expect(
      assertKiloModelAvailable({
        env: {
          ...env,
          ...(scenario === 'missing-secret' ? { NEXTAUTH_SECRET: undefined } : {}),
          ...(scenario === 'override' ? { KILO_OPENROUTER_BASE: 'https://evil.test/api' } : {}),
        },
        submittedModel: 'public/model',
        originalToken: bearer,
        originalOrganizationId: scenario === 'foreign-organization' ? 'other-org' : undefined,
        procedure: 'start',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([401, 404, 302])('does not anonymously retry or skip modern HTTP %s', async status => {
    const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status }));
    await expect(
      assertKiloModelAvailable({
        env,
        submittedModel: 'public/model',
        originalToken: await token(),
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: status === 401 ? 'FORBIDDEN' : 'SERVICE_UNAVAILABLE' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('preserves non-runtime typed credential fallback without issuing proof', async () => {
    const bearer = (
      await signModernKiloToken({
        userId: 'oauth/test',
        secret,
        expiresInSeconds: 3600,
        audience: 'cloud-agent-next',
        tokenPurpose: 'human-api',
        credentialExchange: false,
      })
    ).token;
    const fetchMock = vi
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ valid: true }));
    await assertKiloModelAvailable({
      env,
      submittedModel: 'public/model',
      originalToken: bearer,
      procedure: 'start',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      new Headers(fetchMock.mock.calls[0][1]?.headers).has(RUNTIME_PROXY_ATTESTATION_HEADER)
    ).toBe(false);
  });

  it('allows the e2e catalogue override to stand in for the official route', async () => {
    const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ valid: true }));
    await assertKiloModelAvailable({
      env: {
        ...env,
        KILO_OPENROUTER_BASE: 'https://fake.test/api/openrouter',
        E2E_MODEL_VALIDATION_BASE_URL: 'https://fake.test',
      },
      submittedModel: 'private/model',
      originalToken: await token(),
      procedure: 'start',
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://fake.test/api/openrouter/models/validate');
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).has(RUNTIME_PROXY_ATTESTATION_HEADER)
    ).toBe(true);
  });

  it.each([
    ['without a model route', {}],
    [
      'on a different origin than the model route',
      { KILO_OPENROUTER_BASE: 'https://fake.test/api' },
    ],
  ])('keeps credentials off an e2e catalogue base %s', async (_case, routeEnv) => {
    const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ valid: true }));
    await assertKiloModelAvailable({
      env: { ...env, ...routeEnv, E2E_MODEL_VALIDATION_BASE_URL: 'https://other.test' },
      submittedModel: 'private/model',
      originalToken: await token(),
      procedure: 'start',
    }).catch(() => undefined);
    for (const [input, init] of fetchMock.mock.calls) {
      const url = input instanceof Request ? input.url : input.toString();
      expect(url).not.toContain('other.test');
      if (!url.startsWith('https://backend.test/')) {
        expect(new Headers(init?.headers).has(RUNTIME_PROXY_ATTESTATION_HEADER)).toBe(false);
      }
    }
  });

  it('allows an override that resolves to the exact trusted backend route', async () => {
    const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ valid: true }));
    await assertKiloModelAvailable({
      env: { ...env, KILO_OPENROUTER_BASE: 'https://backend.test/api' },
      submittedModel: 'private/model',
      originalToken: await token(),
      procedure: 'start',
    });
    expect(
      new Headers(fetchMock.mock.calls[0][1]?.headers).has(RUNTIME_PROXY_ATTESTATION_HEADER)
    ).toBe(true);
  });

  it.each([
    [401, 'FORBIDDEN'],
    [404, 'SERVICE_UNAVAILABLE'],
    [302, 'SERVICE_UNAVAILABLE'],
  ] as const)(
    'keeps runtime credentials on the trusted override route without fallback or skip for HTTP %s',
    async (status, expectedCode) => {
      const bearer = await token();
      const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status }));
      await expect(
        assertKiloModelAvailable({
          env: { ...env, KILO_OPENROUTER_BASE: 'https://backend.test/api' },
          submittedModel: 'private/model',
          originalToken: bearer,
          procedure: 'send',
        })
      ).rejects.toMatchObject({ code: expectedCode });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  );
});
