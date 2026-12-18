import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptWithPublicKey } from '@kilocode/encryption';
import type * as EncryptionModule from '@kilocode/encryption';
import { NETWORK_SECRET_LIMITS } from '@kilocode/worker-utils/network-secrets';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { mintNetworkSecretGrants } from '../network-secrets/grants.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import type * as SecretsModule from '../secrets.js';
import type { Env } from '../types.js';
import { createBuildAuthorityChecker } from './build-authority.js';
import { EnvironmentBuildCoordinator, type CoordinatorDeps } from './coordinator.js';
import {
  invalidateBuilderNetworkSecretCache,
  resolveBuilderNetworkSecret,
} from './network-secrets.js';
import type { BuildRow, BuildStore } from './store.js';
import type { EnvironmentActorAccess } from './access.js';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';

const readSecret = vi.hoisted(() => vi.fn());
const decryptSpy = vi.hoisted(() => vi.fn());

vi.mock('../secrets.js', async importOriginal => ({
  ...(await importOriginal<typeof SecretsModule>()),
  readCloudAgentNextSecret: readSecret,
}));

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
    revision: 1,
    trigger: 'manual',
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
  now?: () => number;
  reference?: (environmentId: string) => Promise<EnvironmentReference | null>;
  actorAccess?: (
    owner: EnvironmentReference['owner'],
    userId: string
  ) => Promise<EnvironmentActorAccess>;
  refuse?: (buildId: string) => Promise<void>;
}) {
  return resolveBuilderNetworkSecret({
    env: input.env ?? makeEnv(),
    store: input.store,
    environmentId: ENVIRONMENT_ID,
    physicalSandboxId: 'sbx-builder',
    authority: createBuildAuthorityChecker({
      reference:
        input.reference ?? (async () => INPUT.reference as unknown as EnvironmentReference),
      actorAccess: input.actorAccess ?? (async () => 'manage'),
    }),
    refuse: async (buildId, _reason) => {
      await input.refuse?.(buildId);
    },
    request: {
      credential: input.credential,
      outboundContainerId: input.outboundContainerId ?? CONTAINER_ID,
      url: input.url ?? 'https://api.example.com/v1',
      method: 'GET',
    },
    now: input.now ?? (() => NOW),
  });
}

beforeEach(() => {
  readSecret.mockReset();
  readSecret.mockResolvedValue(privateKeyPem);
  decryptSpy.mockReset();
});

describe('resolveBuilderNetworkSecret', () => {
  it('rejects non-secret, wrong-scope, and mismatched-container credentials before SQLite or key reads', async () => {
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;

    const wrongScope = createControlPlaneCredential(
      'environment-build:22222222-2222-4222-8222-222222222222',
      'secret'
    );
    const nonSecret = createControlPlaneCredential(SCOPE, 'github');
    await expect(run({ store, credential: nonSecret })).resolves.toBeNull();
    await expect(run({ store, credential: wrongScope })).resolves.toBeNull();
    await expect(
      run({ store, credential: alias, outboundContainerId: 'other-container' })
    ).resolves.toBeNull();

    expect(store.environment).not.toHaveBeenCalled();
    expect(store.activeBuild).not.toHaveBeenCalled();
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

    await expect(run({ store, credential: service.alias })).resolves.toMatchObject({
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
      })
    ).resolves.toMatchObject({ type: 'network', key: 'WORKER_TOKEN', value: 'worker-value' });
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(decryptSpy).toHaveBeenCalledTimes(2);

    await expect(
      run({ store, credential: service.alias, url: 'https://other.example.com/' })
    ).resolves.toEqual({ type: 'network-denied', key: 'SERVICE_TOKEN', reason: 'host_mismatch' });
    await expect(
      run({ store, credential: worker.alias, url: 'https://worker.example.com/' })
    ).resolves.toEqual({ type: 'network-denied', key: 'WORKER_TOKEN', reason: 'policy_denied' });

    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(decryptSpy).toHaveBeenCalledTimes(2);
  });

  it('throws for a missing key only when a matched envelope needs decryption', async () => {
    readSecret.mockResolvedValue(undefined);
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;

    await expect(
      run({ store, credential: alias, url: 'https://other.example.com/' })
    ).resolves.toEqual({ type: 'network-denied', key: 'SERVICE_TOKEN', reason: 'host_mismatch' });
    await expect(run({ store, credential: alias })).rejects.toThrow(
      'Network secret encryption key unavailable'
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

  it('rechecks live state after awaiting the private key on a cache miss', async () => {
    const grants = makeGrants();
    const { store, state } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;
    let releaseKey: ((value: string) => void) | undefined;
    readSecret.mockImplementationOnce(
      () =>
        new Promise<string>(resolve => {
          releaseKey = resolve;
        })
    );

    const pending = run({ store, credential: alias });
    await vi.waitFor(() => expect(readSecret).toHaveBeenCalledOnce());
    state.build = { ...state.build, state: 'stopping' } as BuildRow;
    if (releaseKey !== undefined) releaseKey(privateKeyPem);

    await expect(pending).resolves.toBeNull();
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('rejects an unknown alias and a locally inactive build before PostgreSQL or key reads', async () => {
    const grants = makeGrants();
    const { store, state } = makeStore(makeBuild(JSON.stringify(grants)));
    const reference = vi.fn(async () => INPUT.reference as unknown as EnvironmentReference);
    const actorAccess = vi.fn(async (): Promise<EnvironmentActorAccess> => 'manage');
    const unknown = createControlPlaneCredential(SCOPE, 'secret');

    await expect(run({ store, credential: unknown, reference, actorAccess })).resolves.toBeNull();
    expect(reference).not.toHaveBeenCalled();
    expect(actorAccess).not.toHaveBeenCalled();

    state.build = { ...state.build, state: 'stopping' } as BuildRow;
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;
    await expect(run({ store, credential: alias, reference, actorAccess })).resolves.toBeNull();
    expect(reference).not.toHaveBeenCalled();
    expect(actorAccess).not.toHaveBeenCalled();
    expect(readSecret).not.toHaveBeenCalled();
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('checks live authority on cache hits and clears cached secrets and refuses on denial', async () => {
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;
    let access: EnvironmentActorAccess = 'manage';
    const actorAccess = vi.fn(async () => access);
    const refuse = vi.fn(async () => {});

    await expect(run({ store, credential: alias, actorAccess, refuse })).resolves.toMatchObject({
      type: 'network',
      value: 'synthetic-value',
    });
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    access = 'none';
    await expect(run({ store, credential: alias, actorAccess, refuse })).resolves.toBeNull();
    expect(refuse).toHaveBeenCalledExactlyOnceWith('build-1');
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    access = 'manage';
    await expect(run({ store, credential: alias, actorAccess, refuse })).resolves.toMatchObject({
      type: 'network',
      value: 'synthetic-value',
    });
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(decryptSpy).toHaveBeenCalledTimes(2);
  });

  it('fails closed with a retryable error on transient authority failures without refusing', async () => {
    const grants = makeGrants();
    const { store } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;
    const refuse = vi.fn(async () => {});
    const reference = vi.fn(async () => {
      throw new Error('PostgreSQL unavailable');
    });

    await expect(run({ store, credential: alias, reference, refuse })).rejects.toMatchObject({
      name: 'BuilderRetryableError',
      retryable: true,
    });
    expect(refuse).not.toHaveBeenCalled();
    expect(readSecret).not.toHaveBeenCalled();
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('rechecks the local build after awaiting PostgreSQL authority', async () => {
    const grants = makeGrants();
    const { store, state } = makeStore(makeBuild(JSON.stringify(grants)));
    const alias = grantFor(grants, 'SERVICE_TOKEN').alias;
    let release = () => {};
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const reference = vi.fn(async () => {
      await held;
      return INPUT.reference as unknown as EnvironmentReference;
    });

    const pending = run({ store, credential: alias, reference });
    await vi.waitFor(() => expect(reference).toHaveBeenCalledOnce());
    state.build = { ...state.build, state: 'stopping' } as BuildRow;
    release();

    await expect(pending).resolves.toBeNull();
    expect(readSecret).not.toHaveBeenCalled();
    expect(decryptSpy).not.toHaveBeenCalled();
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
