import type { MintRequest } from '@kilocode/sts-contracts';
import * as stsSender from '@kilocode/worker-utils/sts-sender';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import { STS_WEB_BYOC_CREDENTIALS_READ } from '@kilocode/sts-contracts';
import { fetchAwsByocConnection } from './aws-credential-resolver.js';

// The real reader, observed: each call's third argument is the invocation it hands renewals to.
vi.mock('@kilocode/worker-utils/sts-sender', async importOriginal => {
  const actual = await importOriginal<typeof stsSender>();
  return { ...actual, readStsToken: vi.fn(actual.readStsToken) };
});

const MINTED = 'minted.byoc.token';
const identity = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  credentialId: '22222222-2222-4222-8222-222222222222',
};
function mintBinding() {
  return {
    getBundle: vi.fn(),
    mintTokens: vi.fn(async (request: MintRequest) => ({
      status: 'ok' as const,
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: MINTED,
        jti: `jti-${scope}`,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    })),
  };
}

function stsEnv() {
  const STS = mintBinding();
  // Only the fields these requests read; the cast stands in for the rest of the Worker env.
  const env = {
    KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.ai',
    ENVIRONMENT: 'production',
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    STS,
  } as unknown as Env;
  return { env, STS };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(stsSender.readStsToken).mockClear();
});

describe('BYOC requests using production STS', () => {
  it('hands every token read the invocation context', async () => {
    const ctx = { waitUntil: vi.fn() };
    const fetchMock = vi.fn(async () =>
      Response.json({ ...identity, setupStatus: 'ready', credentialsEncrypted: null })
    );
    vi.stubGlobal('fetch', fetchMock);
    const { env } = stsEnv();

    await fetchAwsByocConnection(env, identity, identity.credentialId, ctx);

    const reads = vi.mocked(stsSender.readStsToken).mock.calls;
    expect(reads.map(([, token]) => token)).toEqual([STS_WEB_BYOC_CREDENTIALS_READ]);
    for (const [, , readCtx] of reads) expect(readCtx).toBe(ctx);
  });
});
