import { createExecutionContext } from 'cloudflare:test';
import type { BundleBinding } from '@kilocode/secrets-client';
import {
  verifyBrokerCallerProof,
  type BrokerMethod,
  type BundleResult,
  type MintRequest,
} from '@kilocode/sts-contracts';
import { UTS_ENDPOINTS, utsScopeEntry } from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env, UtsConfig } from '../../src/env';
import { oauthService } from '../../src/oauth/routes';
import { readUtsSecrets, type UtsSecrets } from '../../src/secrets';
import { subjectSsoAuthority } from '../../src/subjects/deps';
import { env as runtimeEnv } from '../runtime/test-env';

/**
 * Every UTS `SecretsBroker` RPC (`getBundle`, `mintTokens`, `secretCrudChallenge`) carries a
 * verifying `uts` caller proof once `STS_BROKER_CALLER_HMAC_KEY` is provisioned, so naming
 * `uts` in STS's enforce list cannot strand a UTS path that still calls proof-less. Each case
 * drives the production entry that reads the key from `env` (`readUtsSecrets`,
 * `subjectSsoAuthority`, `oauthService`'s secret deps), never a test-built proof, so dropping
 * the `brokerProof` argument at a production call site fails here.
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

function brokerEnv(sts: NonNullable<Env['STS']>): Env {
  return { ...runtimeEnv, STS: sts, STS_BROKER_CALLER_HMAC_KEY: KEY };
}

const noBundle = async (): Promise<BundleResult> => {
  throw new Error('unexpected getBundle');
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

  it('attaches a verifying proof to mintTokens (via subjectSsoAuthority reading env)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    let presented: string | undefined;
    const binding: NonNullable<Env['STS']> = {
      getBundle: noBundle,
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

    const authority = subjectSsoAuthority(brokerEnv(binding), config, createExecutionContext());
    await authority({ kind: 'domain', domain: 'example.test' });
    await expectVerifyingProof('mintTokens', presented);
  });

  it('attaches a verifying proof to secretCrudChallenge (via oauthService reading env)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let presented: string | undefined;
    const binding: NonNullable<Env['STS']> = {
      getBundle: noBundle,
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
    };
    const refusing = async () => ({ status: 'invalid' as const });
    const service = oauthService(
      brokerEnv(binding),
      createExecutionContext(),
      config,
      {
        authorizationHandoff: null,
        signer: null,
        scopes: utsScopeEntry,
        recordingMailer: null,
        serviceTokens: refusing,
        botTokenCallers: refusing,
        runtimeDelegationCallers: refusing,
        metadataFetcher: async () => {
          throw new Error('unexpected metadata fetch');
        },
        stsCallers: null,
      },
      async (): Promise<UtsSecrets> => ({ status: 'read', values: {} })
    );
    if (service.kind !== 'ready') throw new Error('expected ready oauth service');
    const { signIn } = await service.deps.secretDeps();
    const lookup = signIn.secretCrudChallenge;
    if (lookup === undefined) throw new Error('expected lookup');

    await expect(
      lookup({ requestId: '11111111-1111-4111-8111-111111111111', nonceHash: 'a'.repeat(64) })
    ).resolves.toMatchObject({ decision: 'approve' });
    await expectVerifyingProof('secretCrudChallenge', presented);
  });
});
