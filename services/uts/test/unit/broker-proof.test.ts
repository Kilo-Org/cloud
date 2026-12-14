import { createExecutionContext } from 'cloudflare:test';
import type { BundleBinding } from '@kilocode/secrets-client';
import {
  brokerProofFromEnv,
  verifyBrokerCallerProof,
  type BrokerMethod,
  type BundleResult,
  type MintRequest,
} from '@kilocode/sts-contracts';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UtsConfig } from '../../src/env';
import { readUtsSecrets } from '../../src/secrets';
import { secretCrudChallengeLookup } from '../../src/signin/secret-crud-confirm';
import { postWeb } from '../../src/web-internal';

/**
 * Every UTS `SecretsBroker` RPC (`getBundle`, `mintTokens`, `secretCrudChallenge`) carries a
 * verifying `uts` caller proof once `STS_BROKER_CALLER_HMAC_KEY` is provisioned, so naming
 * `uts` in STS's enforce list cannot strand a UTS path that still calls proof-less.
 */

const KEY = 'uts-broker-key-that-is-long-enough-01234567890';
const ENV = { STS_BROKER_CALLER_HMAC_KEY: KEY };

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'localhost', origins: ['http://localhost:8800'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

async function expectVerifyingProof(method: BrokerMethod, presented: string | undefined) {
  expect(presented).toBeDefined();
  await expect(verifyBrokerCallerProof(KEY, method, 'development', 'uts', presented)).resolves.toBe(
    true
  );
}

afterEach(() => vi.restoreAllMocks());

describe('UTS broker caller proofs', () => {
  it('attaches a verifying proof to getBundle', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let presented: string | undefined;
    const bundle: BundleResult = {
      status: 'ok',
      workload: 'uts',
      environment: 'development',
      etag: `"${crypto.randomUUID().replaceAll('-', '')}"`,
      stale: false,
      fetchedAt: new Date().toISOString(),
      secrets: {},
      missing: [],
    };
    const binding: BundleBinding = {
      getBundle: async (_request, proof) => {
        presented = proof;
        return bundle;
      },
    };

    const read = await readUtsSecrets(
      { STS: binding, ...ENV },
      { environment: 'development' },
      { waitUntil: vi.fn() }
    );
    expect(read).toMatchObject({ status: 'read' });
    await expectVerifyingProof('getBundle', presented);
  });

  it('attaches a verifying proof to mintTokens (via postWeb/readStsToken)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    let presented: string | undefined;
    const binding = {
      mintTokens: async (request: MintRequest, proof?: string) => {
        presented = proof;
        return {
          status: 'ok' as const,
          tokens: request.tokens.map(({ audience, scope }) => ({
            status: 'issued' as const,
            audience,
            scope,
            token: 'test-service-token',
            jti: 'test-mint-id',
            expiresAt: Math.floor(Date.now() / 1000) + 600,
          })),
        };
      },
    };

    const posted = await postWeb(binding, config, createExecutionContext(), {
      scope: 'web:uts-sso.resolve',
      path: '/api/internal/uts/sso/resolve',
      body: {},
      brokerProof: brokerProofFromEnv(ENV, 'uts', config.environment),
    });
    expect(posted.status).toBe('sent');
    await expectVerifyingProof('mintTokens', presented);
  });

  it('attaches a verifying proof to secretCrudChallenge', async () => {
    let presented: string | undefined;
    const lookup = secretCrudChallengeLookup(
      {
        secretCrudChallenge: async (_request, _options, proof) => {
          presented = proof;
          return {
            decision: 'approve',
            operation: 'update',
            environment: 'production',
            folder: '/workloads/web',
            key: 'APP_SECRET',
            approverSub: 'oauth/runtime-user',
          };
        },
      },
      brokerProofFromEnv(ENV, 'uts', config.environment)
    );
    if (lookup === undefined) throw new Error('expected lookup');

    await expect(
      lookup({ requestId: '11111111-1111-4111-8111-111111111111', nonceHash: 'a'.repeat(64) })
    ).resolves.toMatchObject({ decision: 'approve' });
    await expectVerifyingProof('secretCrudChallenge', presented);
  });
});
