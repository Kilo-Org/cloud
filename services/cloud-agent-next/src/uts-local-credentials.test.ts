import type { BundleResult, MintRequest, MintResult } from '@kilocode/sts-contracts';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localCredentialIssuer, requestUtsLocalCredential } from './uts-local-credentials.js';
import {
  retireSandboxGrants,
  sandboxGrantSelected,
  UTS_SANDBOX_GRANT_KEY,
  type SandboxGrantEnv,
} from './uts-sandbox-grant.js';

vi.mock('@kilocode/sts-contracts', async original => ({
  ...(await original<object>()),
  mintBrokerProof: vi.fn(async () => 'synthetic-broker-proof'),
}));

const sts = {
  async getBundle(): Promise<BundleResult> {
    return { status: 'unavailable', reason: 'internal', retryAfterSeconds: 1 };
  },
  async mintTokens(request: MintRequest): Promise<MintResult> {
    return {
      status: 'ok',
      tokens: request.tokens.map(entry => ({
        status: 'issued' as const,
        audience: entry.audience,
        scope: entry.scope,
        token: 'synthetic-sts-token',
        jti: crypto.randomUUID(),
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    };
  },
};
const env = {
  ENVIRONMENT: 'development',
  STS: sts,
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
};
const END = { session_id: 'session-1:0', authorization_id: 'a', allocation_id: 'b' };
const NOW = Date.parse('2026-12-23T00:00:00Z');

function answer(status: number, body: string | null = null, headers?: Record<string, string>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status, headers }))
  );
}

function freshEnv() {
  return {
    ...env,
    STS: {
      getBundle: sts.getBundle,
      mintTokens: sts.mintTokens,
    },
  };
}

function stsWithMint(mintTokens: (request: MintRequest) => Promise<MintResult>) {
  return {
    async getBundle(): Promise<BundleResult> {
      return { status: 'unavailable', reason: 'internal', retryAfterSeconds: 1 };
    },
    mintTokens(request: MintRequest): Promise<MintResult> {
      return mintTokens(request);
    },
  };
}

function unreadResponse(status: number) {
  const cancel = vi.fn(async () => undefined);
  return {
    response: {
      status,
      ok: status >= 200 && status < 300,
      headers: new Headers(),
      body: { cancel },
    } as unknown as Response,
    cancel,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('localCredentialIssuer', () => {
  it.each([
    [undefined, 'legacy'],
    ['', 'legacy'],
    ['legacy', 'legacy'],
    ['uts', 'uts'],
    ['future', null],
    ['UTS', null],
    [' uts', null],
  ] as const)('maps %j to %j', (value, expected) => {
    expect(localCredentialIssuer(value)).toBe(expected);
  });

  it('selects the sandbox grant only for the parsed uts issuer', () => {
    const env = (value: string | undefined) => ({ SANDBOX_GRANT_ISSUER: value }) as SandboxGrantEnv;
    expect(sandboxGrantSelected(env(undefined))).toBe(false);
    expect(sandboxGrantSelected(env('legacy'))).toBe(false);
    expect(sandboxGrantSelected(env('future'))).toBe(false);
    expect(sandboxGrantSelected(env('uts'))).toBe(true);
  });
});

const srcDir = dirname(fileURLToPath(import.meta.url));

function productionSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return productionSources(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('issuer source of truth', () => {
  it('keeps every production issuer check behind the canonical parsers', () => {
    const rawComparison = /\b(?:RUNTIME_HANDLE_ISSUER|SANDBOX_GRANT_ISSUER)\b\s*(?:===|!==|==|!=)/;
    const offenders = productionSources(srcDir).flatMap(file =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          rawComparison.test(line) ? [`${relative(srcDir, file)}:${index + 1}`] : []
        )
    );
    expect(offenders).toEqual([]);
  });
});

describe('requestUtsLocalCredential', () => {
  it.each([
    ['delta-seconds', 429, '90', 90_000],
    ['an HTTP-date', 502, new Date(NOW + 120_000).toUTCString(), 120_000],
  ] as const)(
    'propagates a Retry-After %s on a UTS failure',
    async (_, status, header, expected) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      try {
        answer(status, null, { 'Retry-After': header });
        await expect(
          requestUtsLocalCredential(
            freshEnv(),
            '/internal/sandbox-grants',
            'uts:sandbox-grant.issue',
            END
          )
        ).resolves.toEqual({ status: 'unavailable', dispatched: true, retryAfterMs: expected });
      } finally {
        clock.mockRestore();
      }
    }
  );

  it('forwards STS retryAfterSeconds as retryAfterMs when STS is unavailable', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const unavailable = stsWithMint(async (): Promise<MintResult> => ({
      status: 'unavailable',
      retryAfterSeconds: 7,
    }));
    await expect(
      requestUtsLocalCredential(
        { ...env, STS: unavailable },
        '/internal/sandbox-grants',
        'uts:sandbox-grant.issue',
        END
      )
    ).resolves.toEqual({ status: 'unavailable', retryAfterMs: 7_000 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('drops a Retry-After header whose millisecond value overflows', async () => {
    answer(429, null, { 'Retry-After': `1${'0'.repeat(307)}` });
    await expect(
      requestUtsLocalCredential(
        freshEnv(),
        '/internal/sandbox-grants',
        'uts:sandbox-grant.issue',
        END
      )
    ).resolves.toEqual({ status: 'unavailable', dispatched: true });
  });

  it('confirms an end only with 204', async () => {
    answer(204);
    await expect(
      requestUtsLocalCredential(
        env,
        '/internal/sandbox-grants',
        'uts:sandbox-grant.issue',
        END,
        undefined,
        'DELETE'
      )
    ).resolves.toEqual({ status: 'ok', body: null });
    for (const [status, body] of [
      [200, '{}'],
      [200, 'null'],
      [202, null],
    ] as const) {
      answer(status, body);
      await expect(
        requestUtsLocalCredential(
          env,
          '/internal/sandbox-grants',
          'uts:sandbox-grant.issue',
          END,
          undefined,
          'DELETE'
        )
      ).resolves.toEqual({ status: 'unavailable', dispatched: true });
    }
  });

  it.each([
    ['a 429 refusal', 429, 'POST', { status: 'unavailable', dispatched: true }],
    ['a 500 refusal', 500, 'POST', { status: 'unavailable', dispatched: true }],
    ['a 502 upstream error', 502, 'POST', { status: 'unavailable', dispatched: true }],
    ['an unexpected 200 on DELETE', 200, 'DELETE', { status: 'unavailable', dispatched: true }],
    ['a 204 on POST', 204, 'POST', { status: 'ok', body: null }],
  ] as const)('cancels the unread body on %s', async (_, status, method, expected) => {
    const { response, cancel } = unreadResponse(status);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response)
    );
    await expect(
      requestUtsLocalCredential(
        env,
        '/internal/sandbox-grants',
        'uts:sandbox-grant.issue',
        END,
        undefined,
        method
      )
    ).resolves.toEqual(expected);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('keeps a 403 refusal fail-closed for a malformed or oversized body', async () => {
    answer(403, '{');
    await expect(
      requestUtsLocalCredential(env, '/internal/sandbox-grants', 'uts:sandbox-grant.issue', END)
    ).resolves.toEqual({ status: 'unavailable', dispatched: true });
    answer(403, JSON.stringify({ error: 'access_denied', error_description: 'x'.repeat(8_192) }));
    await expect(
      requestUtsLocalCredential(env, '/internal/sandbox-grants', 'uts:sandbox-grant.issue', END)
    ).resolves.toEqual({ status: 'unavailable', dispatched: true });
    answer(403, JSON.stringify({ error: 'access_denied', error_description: 'account_inactive' }));
    await expect(
      requestUtsLocalCredential(env, '/internal/sandbox-grants', 'uts:sandbox-grant.issue', END)
    ).resolves.toEqual({
      status: 'denied',
      error: 'access_denied',
      description: 'account_inactive',
    });
  });

  it('aborts a stalled STS token mint at the STS client deadline', async () => {
    vi.useFakeTimers();
    let mintCalls = 0;
    const stalled = stsWithMint(() => {
      mintCalls++;
      return new Promise<MintResult>(() => {});
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const request = requestUtsLocalCredential(
      { ...env, STS: stalled },
      '/internal/sandbox-grants',
      'uts:sandbox-grant.issue',
      END
    );
    let outcome: Awaited<typeof request> | 'pending' | 'rejected' = 'pending';
    void request.then(
      value => {
        outcome = value;
      },
      () => {
        outcome = 'rejected';
      }
    );
    await vi.advanceTimersByTimeAsync(3_000);
    expect(outcome).toBe('pending');
    await vi.advanceTimersByTimeAsync(7_000);
    expect(outcome).toEqual({ status: 'unavailable', retryAfterMs: 2_000 });
    await expect(request).resolves.toEqual({ status: 'unavailable', retryAfterMs: 2_000 });
    expect(mintCalls).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives a cold STS mint its attempt window before starting the UTS deadline', async () => {
    vi.useFakeTimers();
    const minted = stsWithMint(
      request =>
        new Promise<MintResult>(resolve => {
          setTimeout(
            () =>
              resolve({
                status: 'ok',
                tokens: request.tokens.map(entry => ({
                  status: 'issued' as const,
                  audience: entry.audience,
                  scope: entry.scope,
                  token: 'synthetic-cold-sts-token',
                  jti: crypto.randomUUID(),
                  expiresAt: Math.floor(Date.now() / 1000) + 300,
                })),
              }),
            4_000
          );
        })
    );
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ grant_id: 'grant-1', expires_at: 1_800 }), { status: 200 })
    );
    vi.stubGlobal('fetch', fetchMock);
    const request = requestUtsLocalCredential(
      { ...env, STS: minted },
      '/internal/sandbox-grants',
      'uts:sandbox-grant.issue',
      END
    );
    let outcome: Awaited<typeof request> | 'pending' | 'rejected' = 'pending';
    void request.then(
      value => {
        outcome = value;
      },
      () => {
        outcome = 'rejected';
      }
    );
    await vi.advanceTimersByTimeAsync(3_000);
    expect(outcome).toBe('pending');
    expect(fetchMock).not.toHaveBeenCalled();
    // The mint starts after the token client's 10 ms batch window, so allow that on top of 4 s.
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(request).resolves.toMatchObject({
      status: 'ok',
      body: { grant_id: 'grant-1', expires_at: 1_800 },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts a stalled STS token mint when the caller signal aborts', async () => {
    vi.useFakeTimers();
    const stalled = stsWithMint(() => new Promise<MintResult>(() => {}));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    const request = requestUtsLocalCredential(
      { ...env, STS: stalled },
      '/internal/sandbox-grants',
      'uts:sandbox-grant.issue',
      END,
      undefined,
      'POST',
      { signal: controller.signal, timeoutMs: 60_000 }
    );
    let outcome: Awaited<typeof request> | 'pending' | 'rejected' = 'pending';
    void request.then(
      value => {
        outcome = value;
      },
      () => {
        outcome = 'rejected';
      }
    );
    await vi.advanceTimersByTimeAsync(20);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toEqual({ status: 'unavailable', retryAfterMs: 2_000 });
    await expect(request).resolves.toEqual({ status: 'unavailable', retryAfterMs: 2_000 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts and cancels a stalled success body at the shared deadline', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"grant_id":'));
      },
      cancel,
    });
    const fetchMock = vi.fn(async () => new Response(stream, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const request = requestUtsLocalCredential(
      freshEnv(),
      '/internal/sandbox-grants',
      'uts:sandbox-grant.issue',
      END
    );
    let outcome: Awaited<typeof request> | 'pending' | 'rejected' = 'pending';
    void request.then(
      value => {
        outcome = value;
      },
      () => {
        outcome = 'rejected';
      }
    );
    // The token client mints after its 10 ms batch window; the UTS body deadline starts then.
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(outcome).toBe('pending');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(outcome).toEqual({ status: 'unavailable', dispatched: true });
    await expect(request).resolves.toEqual({ status: 'unavailable', dispatched: true });
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns unavailable for a truncated success body', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"grant_id":'));
        controller.close();
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200 }))
    );
    await expect(
      requestUtsLocalCredential(
        freshEnv(),
        '/internal/sandbox-grants',
        'uts:sandbox-grant.issue',
        END
      )
    ).resolves.toEqual({ status: 'unavailable', dispatched: true });
  });

  it('keeps an end queued when UTS answers an unexpected 200', async () => {
    const binding = {
      sessionKey: 'session-1:0',
      sub: 'user-1',
      org: null,
      authorizationId: 'a',
      allocationId: 'b',
      attemptId: 'attempt-1',
      grantId: '11111111-1111-4111-8111-111111111111',
      expiresAt: Date.now() + 60_000,
    };
    const map = new Map<string, unknown>([
      [
        UTS_SANDBOX_GRANT_KEY,
        { generation: 1, attempt: 'attempt-1', current: binding, retiring: [], retryAt: null },
      ],
    ]);
    const storage = {
      get: async <T>(key: string) => map.get(key) as T | undefined,
      put: async (key: string, value: unknown) => void map.set(key, value),
    };
    answer(200, 'null');
    const now = Date.now();
    expect(await retireSandboxGrants({ env, storage, all: true, now })).toBe(now + 60_000);
    expect(map.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({ retiring: [binding] });
  });

  it('propagates UTS Retry-After into the sandbox grant retry schedule', async () => {
    const binding = {
      sessionKey: 'session-1:0',
      sub: 'user-1',
      org: null,
      authorizationId: 'a',
      allocationId: 'b',
      attemptId: 'attempt-1',
      grantId: '11111111-1111-4111-8111-111111111111',
      expiresAt: Date.now() + 60_000,
    };
    const now = Date.now();
    const map = new Map<string, unknown>([
      [
        UTS_SANDBOX_GRANT_KEY,
        {
          generation: 1,
          attempt: 'attempt-1',
          current: null,
          retiring: [binding],
          retryAt: now,
        },
      ],
    ]);
    const storage = {
      get: async <T>(key: string) => map.get(key) as T | undefined,
      put: async (key: string, value: unknown) => void map.set(key, value),
    };
    answer(429, null, { 'Retry-After': '90' });
    expect(await retireSandboxGrants({ env, storage, all: false, now })).toBe(now + 90_000);
    expect(map.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
      retiring: [binding],
      retryAt: now + 90_000,
      retryFailures: 1,
    });
  });

  it('injects a deterministic 429/502/truncated/timeout fault script and recovers', async () => {
    const bindings = [0, 1, 2].map(index => ({
      sessionKey: `session-1:${index}`,
      sub: 'user-1',
      org: null,
      authorizationId: 'a',
      allocationId: `alloc-${index}`,
      attemptId: 'attempt-1',
      grantId: '11111111-1111-4111-8111-111111111111',
      expiresAt: Date.now() + 60_000,
    }));
    let at = Date.now();
    const map = new Map<string, unknown>([
      [
        UTS_SANDBOX_GRANT_KEY,
        {
          generation: 3,
          attempt: 'attempt-1',
          current: null,
          retiring: bindings,
          retryAt: at,
        },
      ],
    ]);
    const storage = {
      get: async <T>(key: string) => map.get(key) as T | undefined,
      put: async (key: string, value: unknown) => void map.set(key, value),
    };
    const faults: ((init?: RequestInit) => Response | Promise<Response>)[] = [
      () => new Response(null, { status: 429, headers: { 'Retry-After': '90' } }),
      () => new Response(null, { status: 502, headers: { 'Retry-After': '60' } }),
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"session_id":'));
              controller.close();
            },
          }),
          { status: 200 }
        ),
      init =>
        new Promise<Response>((_, reject) => {
          const signal = init?.signal;
          const abort = () => reject(new DOMException('Aborted', 'AbortError'));
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        }),
    ];
    let fetchCalls = 0;
    let faultIndex = 0;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls += 1;
      const fault = faults[faultIndex];
      return fault === undefined
        ? Promise.resolve(new Response(null, { status: 500 }))
        : fault(init);
    });
    vi.stubGlobal('fetch', fetchMock);

    const expectedDelays = [90_000, 120_000, 240_000, 480_000];
    for (const [index, delay] of expectedDelays.entries()) {
      faultIndex = index;
      const retryAt = await retireSandboxGrants({
        env,
        storage,
        all: false,
        now: at,
        budgetMs: 200,
      });
      expect(retryAt).toBe(at + delay);
      expect(fetchCalls).toBe((index + 1) * 3);
      expect(map.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
        retiring: bindings,
        retryAt: at + delay,
        retryFailures: index + 1,
      });
      at += delay;
    }

    fetchCalls = 0;
    fetchMock.mockImplementation(async () => {
      fetchCalls++;
      return new Response(null, { status: 204 });
    });
    expect(await retireSandboxGrants({ env, storage, all: false, now: at })).toBeNull();
    expect(fetchCalls).toBe(3);
    expect(map.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
      retiring: [],
      retryAt: null,
      retryFailures: 0,
    });
  });
});
