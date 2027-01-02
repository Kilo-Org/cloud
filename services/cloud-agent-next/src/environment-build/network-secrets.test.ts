import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptWithPublicKey } from '@kilocode/encryption';
import type * as EncryptionModule from '@kilocode/encryption';
import { NETWORK_SECRET_LIMITS } from '@kilocode/worker-utils/network-secrets';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { mintNetworkSecretGrants } from '../network-secrets/grants.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import type { Env } from '../types.js';
import type { CheckBuildAuthority } from './build-authority.js';
import { BuilderRetryableError, type BuilderRefusal } from './builder-errors.js';
import { EnvironmentBuildCoordinator, type CoordinatorDeps } from './coordinator.js';
import {
  invalidateBuilderNetworkSecretCache,
  resolveBuilderNetworkSecret,
  resolveBuilderNetworkSecrets,
} from './network-secrets.js';
import type { BuildRow, BuildStore } from './store.js';

const readSecret = vi.fn<() => string | undefined>();
const decryptSpy = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/encryption', async importOriginal => {
  const actual = await importOriginal<typeof EncryptionModule>();
  return {
    ...actual,
    decryptWithPrivateKey: (
      envelope: Parameters<typeof actual.decryptWithPrivateKey>[0],
      privateKeyPem: Parameters<typeof actual.decryptWithPrivateKey>[1],
      aad?: string
    ) => {
      decryptSpy(envelope, privateKeyPem, aad);
      return actual.decryptWithPrivateKey(envelope, privateKeyPem, aad);
    },
  };
});

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const ENVIRONMENT_ID = '11111111-1111-4111-8111-111111111111';
const SCOPE = builderCredentialScope(ENVIRONMENT_ID);
const CONTAINER_ID = 'builder-container';
const NOW = 1_800_000_000_000;
const DEADLINE = NOW + 24 * 60 * 60_000;

const INPUT = {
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
};
const INPUT_JSON = JSON.stringify(INPUT);

type SecretEntry = { key: string; value: string; hosts: string[] };

function makeGrants(
  entries: SecretEntry[] = [
    { key: 'SERVICE_TOKEN', value: 'synthetic-value', hosts: ['api.example.com'] },
  ]
) {
  const snapshot = Object.fromEntries(
    entries.map(entry => [
      entry.key,
      {
        envelope: encryptWithPublicKey(entry.value, Buffer.from(publicKeyPem)),
        allowedHosts: entry.hosts,
        locations: ['header'],
      },
    ])
  );
  return mintNetworkSecretGrants(SCOPE, snapshot, []);
}

function grantFor<T extends { key: string }>(grants: readonly T[], key: string): T {
  const grant = grants.find(candidate => candidate.key === key);
  if (!grant) throw new Error(`Missing grant ${key}`);
  return grant;
}

function makeEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    SANDBOX_CONTAINERS: { idFromName: () => ({ toString: () => CONTAINER_ID }) },
    WORKER_URL: 'https://worker.example.com',
    KILOCODE_BACKEND_BASE_URL: 'https://backend.example.com',
    KILO_OPENROUTER_BASE: 'https://provider.example.com',
    KILO_SESSION_INGEST_URL: 'https://ingest.example.com',
    get AGENT_ENV_VARS_PRIVATE_KEY() {
      return readSecret();
    },
    ...overrides,
  } as unknown as Env;
}

function makeBuild(grantsJson: string, overrides: Record<string, unknown> = {}): BuildRow {
  return {
    id: 'build-1',
    input: INPUT_JSON,
    network_secret_grants: grantsJson,
    state: 'preparing',
    allocation_id: 'allocation-1',
    created_at: NOW - 1_000,
    deadline_at: DEADLINE,
    actor_user_id: 'user-1',
    stage_times: '{}',
    ...overrides,
  } as unknown as BuildRow;
}

function makeStore(
  build: BuildRow,
  environment = { environmentId: ENVIRONMENT_ID, deletedAt: null as number | null }
) {
  const state = { build, environment };
  const store = {
    environment: vi.fn(() => state.environment),
    activeBuild: vi.fn(() => state.build),
  };
  return { store, state };
}

function run(input: {
  store: ReturnType<typeof makeStore>['store'];
  credential: string;
  env?: Env;
  outboundContainerId?: string;
  url?: string;
  authority?: CheckBuildAuthority;
  refuse?: (buildId: string, reason: BuilderRefusal) => Promise<void>;
  now?: () => number;
}) {
  return resolveBuilderNetworkSecret({
    env: input.env ?? makeEnv(),
    store: input.store,
    environmentId: ENVIRONMENT_ID,
    physicalSandboxId: 'sbx-builder',
    request: {
      credential: input.credential,
      outboundContainerId: input.outboundContainerId ?? CONTAINER_ID,
      url: input.url ?? 'https://api.example.com/v1',
      method: 'GET',
    },
    authority: input.authority ?? (async () => ({ ok: true as const })),
    refuse: input.refuse ?? (async () => {}),
    now: input.now ?? (() => NOW),
  });
}

beforeEach(() => {
  readSecret.mockReset();
  readSecret.mockReturnValue(privateKeyPem);
  decryptSpy.mockReset();
});

describe('resolveBuilderNetworkSecret', () => {
  it('rejects non-secret, wrong-scope, and mismatched-container credentials before SQLite or key reads', async () => {
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));

    const wrongScope = createControlPlaneCredential(
      'environment-build:22222222-2222-4222-8222-222222222222',
      'secret'
    );
    const nonSecret = createControlPlaneCredential(SCOPE, 'github');
    await expect(run({ store, credential: nonSecret, authority })).resolves.toBeNull();
    await expect(run({ store, credential: wrongScope, authority })).resolves.toBeNull();
    await expect(
      run({ store, credential: alias, outboundContainerId: 'other-container', authority })
    ).resolves.toBeNull();

    expect(store.environment).not.toHaveBeenCalled();
    expect(store.activeBuild).not.toHaveBeenCalled();
    expect(authority).not.toHaveBeenCalled();
    expect(readSecret).not.toHaveBeenCalled();
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('checks host and excluded destinations before reading the key, even when the value is cached', async () => {
    const grants = makeGrants([
      { key: 'SERVICE_TOKEN', value: 'synthetic-value', hosts: ['api.example.com'] },
      { key: 'WORKER_TOKEN', value: 'worker-value', hosts: ['worker.example.com'] },
    ]);
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const service = grantFor(grants, 'SERVICE_TOKEN');
    const worker = grantFor(grants, 'WORKER_TOKEN');
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));

    await expect(run({ store, credential: service.alias, authority })).resolves.toMatchObject({
      type: 'network',
      key: 'SERVICE_TOKEN',
      value: 'synthetic-value',
    });
    await expect(
      run({
        store,
        env: makeEnv({ WORKER_URL: 'https://unrelated.example.com' }),
        credential: worker.alias,
        url: 'https://worker.example.com/',
        authority,
      })
    ).resolves.toMatchObject({ type: 'network', key: 'WORKER_TOKEN', value: 'worker-value' });
    expect(authority).toHaveBeenCalledTimes(2);
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(decryptSpy).toHaveBeenCalledTimes(2);

    await expect(
      run({ store, credential: service.alias, url: 'https://other.example.com/', authority })
    ).resolves.toEqual({ type: 'network-denied', key: 'SERVICE_TOKEN', reason: 'host_mismatch' });
    await expect(
      run({ store, credential: worker.alias, url: 'https://worker.example.com/', authority })
    ).resolves.toEqual({ type: 'network-denied', key: 'WORKER_TOKEN', reason: 'policy_denied' });

    expect(authority).toHaveBeenCalledTimes(2);
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(decryptSpy).toHaveBeenCalledTimes(2);
  });

  it('throws for a missing key only when a matched envelope needs decryption', async () => {
    readSecret.mockReturnValue(undefined);
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;

    await expect(
      run({ store, credential: alias, url: 'https://other.example.com/' })
    ).resolves.toEqual({ type: 'network-denied', key: 'SERVICE_TOKEN', reason: 'host_mismatch' });
    await expect(run({ store, credential: alias })).rejects.toThrow(
      'Private key is required to decrypt encrypted secrets'
    );
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('caches parsed build state and decrypted secrets while limiting live reads', async () => {
    const grants = makeGrants();
    const { store, state } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const first = await run({ store, credential: alias });
      expect(first).toMatchObject({
        type: 'network',
        key: 'SERVICE_TOKEN',
        value: 'synthetic-value',
      });
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(readSecret).toHaveBeenCalledTimes(1);
      expect(decryptSpy).toHaveBeenCalledTimes(1);
      // A miss reads live state to match, before the open and after it.
      expect(store.environment).toHaveBeenCalledTimes(3);
      expect(store.activeBuild).toHaveBeenCalledTimes(3);

      parseSpy.mockClear();
      const second = await run({ store, credential: alias });
      expect(second).toMatchObject({
        type: 'network',
        key: 'SERVICE_TOKEN',
        value: 'synthetic-value',
      });
      expect(parseSpy).not.toHaveBeenCalled();
      expect(readSecret).toHaveBeenCalledTimes(1);
      expect(decryptSpy).toHaveBeenCalledTimes(1);
      // A cached hit revalidates live state after the authority check.
      expect(store.environment).toHaveBeenCalledTimes(5);
      expect(store.activeBuild).toHaveBeenCalledTimes(5);

      if (first?.type === 'network') first.allowedHosts.push('mutated.example.com');
      const third = await run({ store, credential: alias });
      expect(third).toMatchObject({ type: 'network', allowedHosts: ['api.example.com'] });
      expect(parseSpy).not.toHaveBeenCalled();

      state.build = makeBuild(JSON.stringify(grants), {
        input: JSON.stringify({ ...INPUT, commands: ['echo changed'] }),
      });
      await expect(run({ store, credential: alias })).resolves.toMatchObject({
        type: 'network',
        value: 'synthetic-value',
      });
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(readSecret).toHaveBeenCalledTimes(2);
      expect(decryptSpy).toHaveBeenCalledTimes(2);

      state.environment = { environmentId: ENVIRONMENT_ID, deletedAt: NOW };
      await expect(run({ store, credential: alias })).resolves.toBeNull();
      state.environment = { environmentId: ENVIRONMENT_ID, deletedAt: null };
      await expect(run({ store, credential: alias })).resolves.toMatchObject({
        type: 'network',
        value: 'synthetic-value',
      });
      expect(readSecret).toHaveBeenCalledTimes(3);
      expect(decryptSpy).toHaveBeenCalledTimes(3);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('rechecks live state after reading the private key on a cache miss', async () => {
    const grants = makeGrants();
    const { store, state } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;
    readSecret.mockImplementationOnce(() => {
      state.build = { ...state.build, state: 'stopping' } as BuildRow;
      return privateKeyPem;
    });

    await expect(run({ store, credential: alias })).resolves.toBeNull();
    expect(store.activeBuild).toHaveBeenCalled();
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('does not serve a cached secret when the build deadline passes during live authority', async () => {
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;
    let now = NOW;
    let delay = false;
    const authority = vi.fn<CheckBuildAuthority>(async () => {
      if (delay) now = DEADLINE;
      return { ok: true as const };
    });

    await expect(
      run({ store, credential: alias, authority, now: () => now })
    ).resolves.toMatchObject({
      type: 'network',
      value: 'synthetic-value',
    });
    delay = true;
    await expect(run({ store, credential: alias, authority, now: () => now })).resolves.toBeNull();
  });

  it('refreshes a cached secret whose TTL passed during live authority', async () => {
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;
    let now = NOW;
    let delay = false;
    const authority = vi.fn<CheckBuildAuthority>(async () => {
      if (delay) now = NOW + 5 * 60_000;
      return { ok: true as const };
    });

    await expect(
      run({ store, credential: alias, authority, now: () => now })
    ).resolves.toMatchObject({
      type: 'network',
      value: 'synthetic-value',
    });
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    delay = true;
    await expect(
      run({ store, credential: alias, authority, now: () => now })
    ).resolves.toMatchObject({
      type: 'network',
      value: 'synthetic-value',
    });
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(decryptSpy).toHaveBeenCalledTimes(2);
  });

  it('expires cached state at the TTL boundary before the build deadline', async () => {
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;
    let now = NOW;
    const clock = () => now;

    await expect(run({ store, credential: alias, now: clock })).resolves.toMatchObject({
      type: 'network',
    });
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    now = NOW + 60 * 60_000;
    await expect(run({ store, credential: alias, now: clock })).resolves.toMatchObject({
      type: 'network',
    });
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(decryptSpy).toHaveBeenCalledTimes(2);

    now = DEADLINE;
    await expect(run({ store, credential: alias, now: clock })).resolves.toBeNull();
  });

  it('caches every secret a build may carry without eviction', async () => {
    const entries = Array.from({ length: NETWORK_SECRET_LIMITS.MAX_SECRETS }, (_, index) => ({
      key: `SERVICE_TOKEN_${index}`,
      value: `value-${index}`,
      hosts: ['api.example.com'],
    }));
    const grants = makeGrants(entries);
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));

    for (const [index, entry] of entries.entries()) {
      await expect(
        run({ store, credential: grantFor(grants, entry.key).alias })
      ).resolves.toMatchObject({ type: 'network', value: entry.value });
      expect(decryptSpy).toHaveBeenCalledTimes(index + 1);
    }
    expect(readSecret).toHaveBeenCalledTimes(entries.length);

    await expect(
      run({ store, credential: grantFor(grants, entries[0].key).alias })
    ).resolves.toMatchObject({ type: 'network', value: entries[0].value });
    expect(readSecret).toHaveBeenCalledTimes(entries.length);
    expect(decryptSpy).toHaveBeenCalledTimes(entries.length);

    const lastEntry = entries[entries.length - 1];
    if (!lastEntry) throw new Error('Missing last secret entry');
    await expect(
      run({ store, credential: grantFor(grants, lastEntry.key).alias })
    ).resolves.toMatchObject({ type: 'network', value: lastEntry.value });
    expect(readSecret).toHaveBeenCalledTimes(entries.length);
    expect(decryptSpy).toHaveBeenCalledTimes(entries.length);
  });

  it('denies cached secrets, clears the cache, and refuses the build when live authority is denied', async () => {
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;
    const refuse = vi.fn<(buildId: string, reason: BuilderRefusal) => Promise<void>>(
      async () => {}
    );
    let allowed = true;
    const authority = vi.fn<CheckBuildAuthority>(async () =>
      allowed
        ? { ok: true as const }
        : { ok: false as const, reason: 'actor_unauthorized' as const }
    );

    await expect(run({ store, credential: alias, authority, refuse })).resolves.toMatchObject({
      type: 'network',
      value: 'synthetic-value',
    });
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    allowed = false;
    await expect(run({ store, credential: alias, authority, refuse })).resolves.toBeNull();
    expect(refuse).toHaveBeenCalledWith('build-1', 'actor_unauthorized');
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    allowed = true;
    await expect(run({ store, credential: alias, authority, refuse })).resolves.toMatchObject({
      type: 'network',
      value: 'synthetic-value',
    });
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(decryptSpy).toHaveBeenCalledTimes(2);
  });

  it('fails closed without refusing when live authority verification is unavailable', async () => {
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;
    const refuse = vi.fn<(buildId: string, reason: BuilderRefusal) => Promise<void>>(
      async () => {}
    );
    const error = new BuilderRetryableError('Build authority verification timed out');
    const authority = vi.fn<CheckBuildAuthority>(async () => {
      throw error;
    });

    await expect(run({ store, credential: alias, authority, refuse })).rejects.toBe(error);
    expect(error.retryable).toBe(true);
    expect(refuse).not.toHaveBeenCalled();
    expect(readSecret).not.toHaveBeenCalled();
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('drops cached state and decrypted secrets when the store cache is invalidated', async () => {
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;

    await expect(run({ store, credential: alias })).resolves.toMatchObject({
      type: 'network',
      value: 'synthetic-value',
    });
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    invalidateBuilderNetworkSecretCache(store);
    await expect(run({ store, credential: alias })).resolves.toMatchObject({
      type: 'network',
      value: 'synthetic-value',
    });
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(decryptSpy).toHaveBeenCalledTimes(2);
  });

  it('drops cached secrets when the coordinator stops the preparing build', async () => {
    const grants = makeGrants();
    let build = makeBuild(JSON.stringify(grants));
    const store = {
      environment: vi.fn(() => ({ environmentId: ENVIRONMENT_ID, deletedAt: null })),
      activeBuild: vi.fn(() => build),
      build: vi.fn((buildId: string) => (buildId === build.id ? build : null)),
      transition: vi.fn((buildId: string, from: readonly string[], patch: object) => {
        if (buildId !== build.id || !from.includes(build.state)) return null;
        build = { ...build, ...patch } as BuildRow;
        return build;
      }),
    };
    const coordinator = new EnvironmentBuildCoordinator(ENVIRONMENT_ID, {
      now: () => NOW,
      armAlarm: vi.fn(async () => {}),
      store: store as unknown as BuildStore,
    } as unknown as CoordinatorDeps);
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;

    await expect(run({ store, credential: alias })).resolves.toMatchObject({
      type: 'network',
      value: 'synthetic-value',
    });
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    await coordinator.cancel(build.id);
    build = { ...build, state: 'preparing' };

    await expect(run({ store, credential: alias })).resolves.toMatchObject({
      type: 'network',
      value: 'synthetic-value',
    });
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(decryptSpy).toHaveBeenCalledTimes(2);
  });
});

describe('resolveBuilderNetworkSecrets', () => {
  function runBatch(input: {
    store: ReturnType<typeof makeStore>['store'];
    credentials: readonly string[];
    env?: Env;
    outboundContainerId?: string;
    url?: string;
    authority?: CheckBuildAuthority;
    refuse?: (buildId: string, reason: BuilderRefusal) => Promise<void>;
    now?: () => number;
  }) {
    return resolveBuilderNetworkSecrets({
      env: input.env ?? makeEnv(),
      store: input.store,
      environmentId: ENVIRONMENT_ID,
      physicalSandboxId: 'sbx-builder',
      request: {
        credentials: input.credentials,
        outboundContainerId: input.outboundContainerId ?? CONTAINER_ID,
        url: input.url ?? 'https://api.example.com/v1',
        method: 'GET',
      },
      authority: input.authority ?? (async () => ({ ok: true as const })),
      refuse: input.refuse ?? (async () => {}),
      now: input.now ?? (() => NOW),
    });
  }

  it('resolves every alias with one builder authority check and one key read', async () => {
    const grants = makeGrants([
      { key: 'SERVICE_TOKEN', value: 'service-value', hosts: ['api.example.com'] },
      { key: 'OTHER_TOKEN', value: 'other-value', hosts: ['api.example.com'] },
    ]);
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const service = grantFor(grants, 'SERVICE_TOKEN');
    const other = grantFor(grants, 'OTHER_TOKEN');
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));

    const outcomes = await runBatch({
      store,
      credentials: [service.alias, other.alias],
      authority,
    });

    expect(outcomes).toEqual([
      {
        ok: true,
        result: expect.objectContaining({
          type: 'network',
          key: 'SERVICE_TOKEN',
          value: 'service-value',
        }),
      },
      {
        ok: true,
        result: expect.objectContaining({
          type: 'network',
          key: 'OTHER_TOKEN',
          value: 'other-value',
        }),
      },
    ]);
    expect(authority).toHaveBeenCalledTimes(1);
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(decryptSpy).toHaveBeenCalledTimes(2);
  });

  it('preserves presented-order denials and per-alias failures in the batch result', async () => {
    const grants = makeGrants([
      { key: 'OTHER_TOKEN', value: 'other-value', hosts: ['other.example.com'] },
      { key: 'SERVICE_TOKEN', value: 'service-value', hosts: ['api.example.com'] },
    ]);
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const denied = grantFor(grants, 'OTHER_TOKEN');
    const service = grantFor(grants, 'SERVICE_TOKEN');
    readSecret.mockReturnValue(undefined);
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));

    const outcomes = await runBatch({
      store,
      credentials: [denied.alias, service.alias],
      authority,
    });

    expect(outcomes[0]).toEqual({
      ok: true,
      result: { type: 'network-denied', key: 'OTHER_TOKEN', reason: 'host_mismatch' },
    });
    expect(outcomes[1]).toEqual({ ok: false, retryable: false });
    expect(authority).toHaveBeenCalledTimes(1);
  });

  it('deduplicates repeated aliases before decrypting', async () => {
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const service = grantFor(grants, 'SERVICE_TOKEN');
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));

    const outcomes = await runBatch({
      store,
      credentials: [service.alias, service.alias],
      authority,
    });

    expect(outcomes).toEqual([
      {
        ok: true,
        result: expect.objectContaining({
          type: 'network',
          key: 'SERVICE_TOKEN',
          value: 'synthetic-value',
        }),
      },
      {
        ok: true,
        result: expect.objectContaining({
          type: 'network',
          key: 'SERVICE_TOKEN',
          value: 'synthetic-value',
        }),
      },
    ]);
    expect(authority).toHaveBeenCalledTimes(1);
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(decryptSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects batches over the distinct alias limit before reading the build or key', async () => {
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const credentials = Array.from({ length: NETWORK_SECRET_LIMITS.MAX_SECRETS + 1 }, () =>
      createControlPlaneCredential(SCOPE, 'secret')
    );

    const outcomes = await runBatch({ store, credentials, authority });

    expect(outcomes).toHaveLength(NETWORK_SECRET_LIMITS.MAX_SECRETS + 1);
    expect(outcomes.every(outcome => !outcome.ok && !outcome.retryable)).toBe(true);
    expect(store.environment).not.toHaveBeenCalled();
    expect(store.activeBuild).not.toHaveBeenCalled();
    expect(authority).not.toHaveBeenCalled();
    expect(readSecret).not.toHaveBeenCalled();
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('refuses and invalidates once when authority denies a batched request', async () => {
    const grants = makeGrants([
      { key: 'SERVICE_TOKEN', value: 'service-value', hosts: ['api.example.com'] },
      { key: 'OTHER_TOKEN', value: 'other-value', hosts: ['api.example.com'] },
    ]);
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const service = grantFor(grants, 'SERVICE_TOKEN');
    const other = grantFor(grants, 'OTHER_TOKEN');
    const refuse = vi.fn<(buildId: string, reason: BuilderRefusal) => Promise<void>>(
      async () => {}
    );
    const authority = vi.fn<CheckBuildAuthority>(async () => ({
      ok: false as const,
      reason: 'actor_unauthorized' as const,
    }));

    const outcomes = await runBatch({
      store,
      credentials: [service.alias, other.alias],
      authority,
      refuse,
    });

    expect(outcomes).toEqual([
      { ok: true, result: null },
      { ok: true, result: null },
    ]);
    expect(authority).toHaveBeenCalledTimes(1);
    expect(refuse).toHaveBeenCalledExactlyOnceWith('build-1', 'actor_unauthorized');
    expect(readSecret).not.toHaveBeenCalled();
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('keeps live-store reads constant across a batch of cache misses', async () => {
    const grants = makeGrants([
      { key: 'SERVICE_TOKEN', value: 'service-value', hosts: ['api.example.com'] },
      { key: 'OTHER_TOKEN', value: 'other-value', hosts: ['api.example.com'] },
      { key: 'THIRD_TOKEN', value: 'third-value', hosts: ['api.example.com'] },
    ]);
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const credentials = ['SERVICE_TOKEN', 'OTHER_TOKEN', 'THIRD_TOKEN'].map(
      key => grantFor(grants, key).alias
    );

    const outcomes = await runBatch({ store, credentials, authority });

    expect(outcomes).toEqual([
      expect.objectContaining({
        ok: true,
        result: expect.objectContaining({
          type: 'network',
          key: 'SERVICE_TOKEN',
          value: 'service-value',
        }),
      }),
      expect.objectContaining({
        ok: true,
        result: expect.objectContaining({
          type: 'network',
          key: 'OTHER_TOKEN',
          value: 'other-value',
        }),
      }),
      expect.objectContaining({
        ok: true,
        result: expect.objectContaining({
          type: 'network',
          key: 'THIRD_TOKEN',
          value: 'third-value',
        }),
      }),
    ]);
    // One live read before authority, one before opening, one after opening.
    expect(store.environment).toHaveBeenCalledTimes(3);
    expect(store.activeBuild).toHaveBeenCalledTimes(3);
    expect(authority).toHaveBeenCalledTimes(1);
    expect(decryptSpy).toHaveBeenCalledTimes(3);
  });

  it('keeps live-store reads constant across a batch of cache hits', async () => {
    const grants = makeGrants([
      { key: 'SERVICE_TOKEN', value: 'service-value', hosts: ['api.example.com'] },
      { key: 'OTHER_TOKEN', value: 'other-value', hosts: ['api.example.com'] },
      { key: 'THIRD_TOKEN', value: 'third-value', hosts: ['api.example.com'] },
    ]);
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const credentials = ['SERVICE_TOKEN', 'OTHER_TOKEN', 'THIRD_TOKEN'].map(
      key => grantFor(grants, key).alias
    );
    const warm = await runBatch({ store, credentials, authority });
    expect(warm.map(outcome => outcome.ok)).toEqual([true, true, true]);
    store.environment.mockClear();
    store.activeBuild.mockClear();
    readSecret.mockClear();
    decryptSpy.mockClear();

    const outcomes = await runBatch({ store, credentials, authority });

    expect(outcomes.map(outcome => outcome.ok)).toEqual([true, true, true]);
    // One live read before authority and one post-authority check for the whole batch.
    expect(store.environment).toHaveBeenCalledTimes(2);
    expect(store.activeBuild).toHaveBeenCalledTimes(2);
    expect(readSecret).not.toHaveBeenCalled();
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('keeps live-store reads constant across a mixed cache-hit and cache-miss batch', async () => {
    const grants = makeGrants([
      { key: 'SERVICE_TOKEN', value: 'service-value', hosts: ['api.example.com'] },
      { key: 'OTHER_TOKEN', value: 'other-value', hosts: ['api.example.com'] },
    ]);
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const service = grantFor(grants, 'SERVICE_TOKEN');
    const other = grantFor(grants, 'OTHER_TOKEN');
    await runBatch({ store, credentials: [service.alias], authority });
    store.environment.mockClear();
    store.activeBuild.mockClear();
    decryptSpy.mockClear();

    const outcomes = await runBatch({
      store,
      credentials: [service.alias, other.alias],
      authority,
    });

    expect(outcomes).toEqual([
      {
        ok: true,
        result: expect.objectContaining({
          type: 'network',
          key: 'SERVICE_TOKEN',
          value: 'service-value',
        }),
      },
      {
        ok: true,
        result: expect.objectContaining({
          type: 'network',
          key: 'OTHER_TOKEN',
          value: 'other-value',
        }),
      },
    ]);
    // One live read before authority, one for cache hits after authority, one after the legacy
    // key read, and one after opening the missed envelope.
    expect(store.environment).toHaveBeenCalledTimes(4);
    expect(store.activeBuild).toHaveBeenCalledTimes(4);
    expect(decryptSpy).toHaveBeenCalledTimes(1);
  });

  it('fails cached hits closed without key work when live state disappears after authority', async () => {
    const grants = makeGrants([
      { key: 'SERVICE_TOKEN', value: 'service-value', hosts: ['api.example.com'] },
      { key: 'OTHER_TOKEN', value: 'other-value', hosts: ['api.example.com'] },
    ]);
    const { store, state } = makeStore(makeBuild(JSON.stringify(grants)));
    const authorityOk = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const service = grantFor(grants, 'SERVICE_TOKEN');
    const other = grantFor(grants, 'OTHER_TOKEN');
    await runBatch({ store, credentials: [service.alias, other.alias], authority: authorityOk });
    expect(decryptSpy).toHaveBeenCalledTimes(2);
    store.environment.mockClear();
    store.activeBuild.mockClear();
    readSecret.mockClear();
    decryptSpy.mockClear();
    const authority = vi.fn<CheckBuildAuthority>(async () => {
      state.build = { ...state.build, state: 'stopping' } as BuildRow;
      return { ok: true as const };
    });

    const outcomes = await runBatch({
      store,
      credentials: [service.alias, other.alias],
      authority,
    });

    expect(outcomes).toEqual([
      { ok: true, result: null },
      { ok: true, result: null },
    ]);
    expect(store.environment).toHaveBeenCalledTimes(2);
    expect(store.activeBuild).toHaveBeenCalledTimes(2);
    expect(readSecret).not.toHaveBeenCalled();
    expect(decryptSpy).not.toHaveBeenCalled();

    state.build = { ...state.build, state: 'preparing' } as BuildRow;
    const restored = await runBatch({
      store,
      credentials: [service.alias, other.alias],
      authority: authorityOk,
    });
    expect(restored.map(outcome => outcome.ok)).toEqual([true, true]);
    expect(decryptSpy).toHaveBeenCalledTimes(2);
  });

  it('preserves per-alias outcomes when the post-authority liveness check throws', async () => {
    const grants = makeGrants([
      { key: 'OTHER_TOKEN', value: 'other-value', hosts: ['other.example.com'] },
      { key: 'SERVICE_TOKEN', value: 'service-value', hosts: ['api.example.com'] },
    ]);
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const denied = grantFor(grants, 'OTHER_TOKEN');
    const service = grantFor(grants, 'SERVICE_TOKEN');
    const error = new BuilderRetryableError('Live build verification failed');
    const authority = vi.fn<CheckBuildAuthority>(async () => {
      store.environment.mockImplementation(() => {
        throw error;
      });
      return { ok: true as const };
    });

    const outcomes = await runBatch({
      store,
      credentials: [denied.alias, service.alias],
      authority,
    });

    expect(outcomes[0]).toEqual({
      ok: true,
      result: { type: 'network-denied', key: 'OTHER_TOKEN', reason: 'host_mismatch' },
    });
    expect(outcomes[1]).toEqual({ ok: false, retryable: true });
  });

  it('skips the post-open live check when every envelope fails to decrypt', async () => {
    const grants = makeGrants([
      { key: 'SERVICE_TOKEN', value: 'service-value', hosts: ['api.example.com'] },
      { key: 'OTHER_TOKEN', value: 'other-value', hosts: ['api.example.com'] },
    ]);
    const corrupted = grants.map(grant => {
      if (!('envelope' in grant) || !('encryptedData' in grant.envelope)) return grant;
      const bytes = Buffer.from(grant.envelope.encryptedData, 'base64');
      bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
      return {
        ...grant,
        envelope: { ...grant.envelope, encryptedData: bytes.toString('base64') },
      };
    });
    const { store } = makeStore(makeBuild(JSON.stringify(corrupted)));
    const credentials = corrupted.map(grant => grant.alias);

    const outcomes = await runBatch({ store, credentials });

    expect(outcomes).toEqual([
      { ok: false, retryable: false },
      { ok: false, retryable: false },
    ]);
    // One live read before authority and one before opening; no post-open check runs.
    expect(store.environment).toHaveBeenCalledTimes(2);
    expect(store.activeBuild).toHaveBeenCalledTimes(2);
    expect(decryptSpy).toHaveBeenCalledTimes(2);
  });

  it('returns nulls and keeps the cache cold when live state disappears after opening envelopes', async () => {
    const grants = makeGrants([
      { key: 'SERVICE_TOKEN', value: 'service-value', hosts: ['api.example.com'] },
      { key: 'OTHER_TOKEN', value: 'other-value', hosts: ['api.example.com'] },
    ]);
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const service = grantFor(grants, 'SERVICE_TOKEN');
    const other = grantFor(grants, 'OTHER_TOKEN');
    let expired = false;
    const now = () => (expired ? DEADLINE : NOW);
    decryptSpy.mockImplementationOnce(() => {
      expired = true;
    });

    const outcomes = await runBatch({
      store,
      credentials: [service.alias, other.alias],
      now,
    });

    expect(outcomes).toEqual([
      { ok: true, result: null },
      { ok: true, result: null },
    ]);
    // One live read before authority, one before opening, one after opening.
    expect(store.environment).toHaveBeenCalledTimes(3);
    expect(store.activeBuild).toHaveBeenCalledTimes(3);
    expect(decryptSpy).toHaveBeenCalledTimes(2);

    expired = false;
    store.environment.mockClear();
    store.activeBuild.mockClear();
    decryptSpy.mockClear();
    const restored = await runBatch({
      store,
      credentials: [service.alias, other.alias],
      now,
    });
    expect(restored.map(outcome => outcome.ok)).toEqual([true, true]);
    expect(decryptSpy).toHaveBeenCalledTimes(2);
  });
});
