import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { encryptWithPublicKey } from '@kilocode/encryption';
import { NETWORK_SECRET_LIMITS } from '@kilocode/worker-utils/network-secrets';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { mintNetworkSecretGrants } from '../network-secrets/grants.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import type { NetworkSecretBatchResolution } from '../network-secrets/contract.js';
import type { Env } from '../types.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const { EnvironmentBuild } = await import('./environment-build-do.js');

const ENVIRONMENT_ID = '11111111-1111-4111-8111-111111111111';
const SCOPE = builderCredentialScope(ENVIRONMENT_ID);
const CONTAINER_ID = 'builder-container';
const NOW = Date.now();
const DEADLINE = NOW + 24 * 60 * 60_000;
const INPUT = JSON.stringify({
  reference: {
    environmentId: ENVIRONMENT_ID,
    owner: { type: 'user', id: 'user-1' },
    configurationRevision: 1,
    repository: { platform: 'github', repoFullName: 'acme/widgets' },
  },
  repoFullName: 'acme/widgets',
  commands: [],
  plainVars: {},
  target: { provider: 'cloudflare-containers', instance: 'standard-3' },
});

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

function rpcHarness() {
  const grants = mintNetworkSecretGrants(
    SCOPE,
    {
      SERVICE_TOKEN: {
        envelope: encryptWithPublicKey('synthetic-value', Buffer.from(publicKeyPem)),
        allowedHosts: ['api.example.com'],
        locations: ['header'],
      },
    },
    []
  );
  const readKey = vi.fn(() => privateKeyPem);
  const build = {
    id: 'build-1',
    input: INPUT,
    network_secret_grants: JSON.stringify(grants),
    state: 'preparing',
    allocation_id: 'allocation-1',
    created_at: NOW - 1_000,
    deadline_at: DEADLINE,
    actor_user_id: 'user-1',
    revision: 1,
    trigger: 'manual',
    stage_times: '{}',
  };
  const store = {
    environment: vi.fn(() => ({ environmentId: ENVIRONMENT_ID, deletedAt: null })),
    activeBuild: vi.fn(() => build),
  };
  const env = {
    SANDBOX_CONTAINERS: {
      idFromName: () => ({ toString: () => CONTAINER_ID }),
    },
    WORKER_URL: 'https://worker.example.com',
    KILOCODE_BACKEND_BASE_URL: 'https://backend.example.com',
    KILO_OPENROUTER_BASE: 'https://provider.example.com',
    KILO_SESSION_INGEST_URL: 'https://ingest.example.com',
    get AGENT_ENV_VARS_PRIVATE_KEY() {
      return readKey();
    },
  } as unknown as Env;
  const instance = Object.assign(Object.create(EnvironmentBuild.prototype), {
    initialized: Promise.resolve(),
    env,
    store,
    authorityFor: () => ({ authority: async () => ({ ok: true as const }) }),
    refuseBuild: async () => {},
  }) as {
    resolveNetworkSecrets(input: {
      credentials: readonly string[];
      outboundContainerId: string;
      url: string;
      method: string;
    }): Promise<NetworkSecretBatchResolution[]>;
  };
  return { instance, store, readKey, grants };
}

describe('EnvironmentBuild.resolveNetworkSecrets', () => {
  it('deduplicates repeated aliases before reading the key or opening envelopes', async () => {
    const { instance, readKey, grants } = rpcHarness();
    const alias = grants[0]?.alias;
    if (!alias) throw new Error('Missing grant fixture');

    const outcomes = await instance.resolveNetworkSecrets({
      credentials: [alias, alias],
      outboundContainerId: CONTAINER_ID,
      url: 'https://api.example.com/v1',
      method: 'GET',
    });

    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]).toMatchObject({
      ok: true,
      result: { type: 'network', key: 'SERVICE_TOKEN', value: 'synthetic-value' },
    });
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(readKey).toHaveBeenCalledTimes(1);
  });

  it('rejects batches over the distinct alias limit before touching the build store', async () => {
    const { instance, store, readKey } = rpcHarness();
    const credentials = Array.from({ length: NETWORK_SECRET_LIMITS.MAX_SECRETS + 1 }, () =>
      createControlPlaneCredential(SCOPE, 'secret')
    );

    const outcomes = await instance.resolveNetworkSecrets({
      credentials,
      outboundContainerId: CONTAINER_ID,
      url: 'https://api.example.com/v1',
      method: 'GET',
    });

    expect(outcomes).toHaveLength(credentials.length);
    expect(outcomes.every(outcome => !outcome.ok && !outcome.retryable)).toBe(true);
    expect(store.environment).not.toHaveBeenCalled();
    expect(store.activeBuild).not.toHaveBeenCalled();
    expect(readKey).not.toHaveBeenCalled();
  });

  it('keeps the deduplicated resolver off the DO RPC surface', () => {
    expect('resolveUniqueNetworkSecrets' in EnvironmentBuild.prototype).toBe(false);
  });
});
