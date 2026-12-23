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

function answer(status: number, body: string | null = null, headers?: HeadersInit) {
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
      [400, '{}'],
      [404, null],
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
      ).resolves.toEqual({ status: 'unconfirmed' });
    }
    for (const status of [408, 425, 429, 500, 502, 503]) {
      answer(status, null);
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
    ['an unexpected 200 on DELETE', 200, 'DELETE', { status: 'unconfirmed' }],
    ['a 400 on DELETE', 400, 'DELETE', { status: 'unconfirmed' }],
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
    expect(outcome).toEqual({ status: 'unavailable' });
    await expect(request).resolves.toEqual({ status: 'unavailable' });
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
    expect(outcome).toEqual({ status: 'unavailable' });
    await expect(request).resolves.toEqual({ status: 'unavailable' });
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

  it('propagates valid delta-seconds and HTTP-date Retry-After headers', async () => {
    answer(429, null, { 'Retry-After': '120' });
    await expect(
      requestUtsLocalCredential(
        freshEnv(),
        '/internal/sandbox-grants',
        'uts:sandbox-grant.issue',
        END
      )
    ).resolves.toEqual({ status: 'unavailable', dispatched: true, retryAfterMs: 120_000 });

    answer(503, null, { 'Retry-After': ' 45 ' });
    await expect(
      requestUtsLocalCredential(
        freshEnv(),
        '/internal/sandbox-grants',
        'uts:sandbox-grant.issue',
        END,
        undefined,
        'DELETE'
      )
    ).resolves.toEqual({ status: 'unavailable', dispatched: true, retryAfterMs: 45_000 });

    const httpDate = 'Sun, 06 Nov 1994 08:49:37 GMT';
    answer(429, null, { 'Retry-After': httpDate });
    await expect(
      requestUtsLocalCredential(
        freshEnv(),
        '/internal/sandbox-grants',
        'uts:sandbox-grant.issue',
        END
      )
    ).resolves.toEqual({
      status: 'unavailable',
      dispatched: true,
      retryAfterAt: Date.parse(httpDate),
    });

    answer(429, null, { 'Retry-After': '9999999999' });
    await expect(
      requestUtsLocalCredential(
        freshEnv(),
        '/internal/sandbox-grants',
        'uts:sandbox-grant.issue',
        END
      )
    ).resolves.toEqual({
      status: 'unavailable',
      dispatched: true,
      retryAfterMs: 9_999_999_999_000,
    });
  });

  it.each([
    'soon',
    '-5',
    '1.5',
    'Sun, 30 Feb 1994 08:49:37 GMT',
    'Mon, 06 Nov 1994 08:49:37 GMT',
    'Sun, 06 Nov 1994 08:49:37 UTC',
    '9'.repeat(400),
  ])('ignores a malformed Retry-After %j', async header => {
    answer(502, null, { 'Retry-After': header });
    await expect(
      requestUtsLocalCredential(
        freshEnv(),
        '/internal/sandbox-grants',
        'uts:sandbox-grant.issue',
        END
      )
    ).resolves.toEqual({ status: 'unavailable', dispatched: true });
  });

  it('propagates an STS retryAfterSeconds hint without contacting UTS', async () => {
    const rateLimited = stsWithMint(async () => ({ status: 'unavailable', retryAfterSeconds: 7 }));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      requestUtsLocalCredential(
        { ...env, STS: rateLimited },
        '/internal/sandbox-grants',
        'uts:sandbox-grant.issue',
        END
      )
    ).resolves.toEqual({ status: 'unavailable', retryAfterMs: 7_000 });
    expect(fetchMock).not.toHaveBeenCalled();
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

  it('continues to later ends after a per-end refusal and keeps only the refused end queued', async () => {
    const bindings = ['a', 'b', 'c'].map((allocationId, index) => ({
      sessionKey: `session-1:${index}`,
      sub: 'user-1',
      org: null,
      authorizationId: 'a',
      allocationId,
      attemptId: 'attempt-1',
      grantId: '00000000-0000-0000-0000-000000000000',
      expiresAt: Date.now() + 60_000,
    }));
    const map = new Map<string, unknown>([
      [
        UTS_SANDBOX_GRANT_KEY,
        {
          generation: bindings.length,
          attempt: 'attempt-1',
          current: null,
          retiring: bindings,
          retryAt: null,
        },
      ],
    ]);
    const storage = {
      get: async <T>(key: string) => map.get(key) as T | undefined,
      put: async (key: string, value: unknown) => void map.set(key, value),
    };
    const statuses = [400, 204, 404];
    const fetchMock = vi.fn(async () => new Response(null, { status: statuses.shift() ?? 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const now = Date.now();
    expect(await retireSandboxGrants({ env, storage, all: false, now })).toBe(now + 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(map.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
      retiring: [bindings[0], bindings[2]],
      retryAt: now + 60_000,
    });
  });
});
