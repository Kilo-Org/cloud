import type { BundleResult, MintRequest, MintResult } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestUtsLocalCredential } from './uts-local-credentials.js';
import { retireSandboxGrants, UTS_SANDBOX_GRANT_KEY } from './uts-sandbox-grant.js';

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

function answer(status: number, body: string | null = null) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status }))
  );
}

afterEach(() => vi.unstubAllGlobals());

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
});
