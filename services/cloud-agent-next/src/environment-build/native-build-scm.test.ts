import { describe, expect, it, vi } from 'vitest';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import type { BuildRow } from './store.js';
import { createNativeBuildScm } from './native-build-scm.js';
import { issueBuildScmGrant } from './scm-credentials.js';

const environmentId = '11111111-1111-4111-8111-111111111111';
const buildId = '22222222-2222-4222-8222-222222222222';
const allocationId = '33333333-3333-4333-8333-333333333333';
const userId = 'user-builder';
const outboundContainerId = 'container-1';
const initialNow = 1_000_000;
const deadlineAt = initialNow + 24 * 60 * 60 * 1000;
const capabilityCacheMs = 3 * 60 * 60 * 1000;

function buildRow(overrides: Partial<BuildRow>): BuildRow {
  return {
    id: buildId,
    request_id: 'request-1',
    revision: 1,
    trigger: 'manual',
    actor_user_id: userId,
    input: '{}',
    encrypted_secrets: null,
    network_secret_grants: null,
    instance: 'standard-3',
    runtime_release: null,
    state: 'preparing',
    outcome: null,
    failure_reason: null,
    failure_detail: null,
    allocation_id: allocationId,
    credential_hash: null,
    launched_at: null,
    last_heartbeat_at: null,
    last_event_sequence: null,
    runner_step: null,
    source_commit: null,
    source_branch: null,
    setup_duration_ms: null,
    capture_id: null,
    capture_result: null,
    provider_state: null,
    pin_group: null,
    admission: null,
    billing_admission: null,
    cleanup_attempts: 0,
    cleanup_error: null,
    next_cleanup_at: null,
    log_seq: 0,
    log_bytes: 0,
    log_truncated: false,
    stage_times: '{}',
    created_at: 0,
    deadline_at: deadlineAt,
    finished_at: null,
    ...overrides,
  };
}

function buildInput(repositories: readonly string[]): string {
  const first = repositories[0]!;
  if (repositories.length === 1) {
    return JSON.stringify({
      reference: {
        environmentId,
        owner: { type: 'user', id: userId },
        configurationRevision: 1,
        repository: { platform: 'github', repoFullName: first },
      },
      repoFullName: first,
      commands: [],
      plainVars: {},
    });
  }
  return JSON.stringify({
    reference: {
      environmentId,
      owner: { type: 'user', id: userId },
      configurationRevision: 1,
      repositories: repositories.map(repoFullName => ({
        identity: { platform: 'github', repoFullName },
        repoFullName,
        leaf: repoFullName.split('/')[1]!,
      })),
    },
    commands: [],
    plainVars: {},
  });
}

function member(repoFullName: string) {
  return {
    identity: { platform: 'github' as const, repoFullName },
    repoFullName,
    leaf: repoFullName.split('/')[1]!,
  };
}

function parseProviderState(value: string | null): unknown {
  if (value == null) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

type BrokerResult = {
  success: true;
  capability: string;
  source: 'installation';
  installationId: string;
  appType: 'standard';
};

async function setup(
  options: {
    repositories?: readonly string[];
    capabilityFor?: (repo: string) => string;
  } = {}
) {
  const repositories = options.repositories ?? ['acme/one'];
  const scope = builderCredentialScope(environmentId);
  let currentTime = initialNow;
  let row = buildRow({ input: buildInput(repositories) });
  const environment: { environmentId: string; deletedAt: number | null } | null = {
    environmentId,
    deletedAt: null,
  };
  const broker = vi.fn(async (params: { githubRepo?: string }): Promise<BrokerResult> => ({
    success: true,
    capability: options.capabilityFor?.(params.githubRepo ?? '') ?? 'kgh2.build',
    source: 'installation',
    installationId: '123',
    appType: 'standard',
  }));
  const env = {
    SANDBOX_CONTAINERS: { idFromName: vi.fn(() => ({ toString: () => outboundContainerId })) },
    GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: broker },
  } as unknown as Parameters<typeof createNativeBuildScm>[0]['env'];
  const grant = await issueBuildScmGrant({
    env,
    provider: 'cloudflare-containers',
    owner: {
      environmentId,
      buildId,
      allocationId,
      sandboxId: scope,
      userId,
    },
    outboundContainerId,
    members: repositories.map(member),
    now: initialNow,
    deadlineAt,
  });
  row = {
    ...row,
    provider_state: JSON.stringify({ format: 1, scm: grant }),
  };
  const store = {
    activeBuild: vi.fn(() => row),
    environment: vi.fn(() => environment),
    build: vi.fn((id: string) => (id === row.id ? row : null)),
    providerState: vi.fn((id: string) =>
      id === row.id ? parseProviderState(row.provider_state) : undefined
    ),
    setProviderState: vi.fn((id: string, value: unknown) => {
      if (id !== row.id) return;
      row = { ...row, provider_state: JSON.stringify(value) };
    }),
  };
  const transaction = vi.fn();
  const scm = createNativeBuildScm({
    env,
    store: store as unknown as Parameters<typeof createNativeBuildScm>[0]['store'],
    transaction: <T>(write: () => T): T => {
      transaction();
      return write();
    },
    environmentId,
    physicalSandboxId: 'builder-container',
    now: () => currentTime,
  });
  return {
    scm,
    store,
    transaction,
    broker,
    env,
    grant,
    alias: grant.scm.alias!,
    url: 'https://github.com/acme/one.git',
    updateRow: (patch: Partial<BuildRow>) => {
      row = { ...row, ...patch };
    },
    setNow: (value: number) => {
      currentTime = value;
    },
  };
}

type ResolveRequest = {
  credential: string;
  outboundContainerId: string;
  url: string;
  method: string;
};

function request(f: Awaited<ReturnType<typeof setup>>, overrides: Partial<ResolveRequest> = {}) {
  return {
    credential: f.alias,
    outboundContainerId,
    url: f.url,
    method: 'GET',
    ...overrides,
  };
}

describe('native build SCM credential resolution', () => {
  it('serves a current cached capability from one activeBuild and environment read with no writes', async () => {
    const f = await setup();

    await expect(f.scm.resolveCredential(request(f))).resolves.toEqual({
      credential: 'kgh2.build',
    });

    expect(f.store.activeBuild).toHaveBeenCalledTimes(1);
    expect(f.store.environment).toHaveBeenCalledTimes(1);
    expect(f.store.build).not.toHaveBeenCalled();
    expect(f.store.providerState).not.toHaveBeenCalled();
    expect(f.store.setProviderState).not.toHaveBeenCalled();
    expect(f.transaction).not.toHaveBeenCalled();
  });

  it('routes a multi-repository request through selectScmEntry on the cache hit path', async () => {
    const f = await setup({
      repositories: ['acme/one', 'acme/two'],
      capabilityFor: repo => (repo === 'acme/two' ? 'kgh2.two' : 'kgh2.one'),
    });

    await expect(
      f.scm.resolveCredential(request(f, { url: 'https://api.github.com/repos/acme/two/issues' }))
    ).resolves.toEqual({ credential: 'kgh2.two' });
    expect(f.store.setProviderState).not.toHaveBeenCalled();
    expect(f.transaction).not.toHaveBeenCalled();
  });

  it('misses the parse cache when provider_state changes out of band', async () => {
    const f = await setup();
    await expect(f.scm.resolveCredential(request(f))).resolves.toEqual({
      credential: 'kgh2.build',
    });

    f.updateRow({ provider_state: JSON.stringify({ format: 1, scm: 'retired' }) });

    await expect(f.scm.resolveCredential(request(f))).resolves.toBeNull();
    expect(f.store.setProviderState).not.toHaveBeenCalled();
    expect(f.transaction).not.toHaveBeenCalled();
  });

  it('expires parse cache entries after their TTL without writing', async () => {
    const f = await setup();
    await expect(f.scm.resolveCredential(request(f))).resolves.toEqual({
      credential: 'kgh2.build',
    });

    f.setNow(initialNow + 61_000);

    await expect(f.scm.resolveCredential(request(f))).resolves.toEqual({
      credential: 'kgh2.build',
    });
    expect(f.store.setProviderState).not.toHaveBeenCalled();
    expect(f.transaction).not.toHaveBeenCalled();
  });

  it('keeps cached parses bounded across more than four builds', async () => {
    const f = await setup();
    const buildIds = [
      buildId,
      '55555555-5555-4555-8555-555555555555',
      '66666666-6666-4666-8666-666666666666',
      '77777777-7777-4777-8777-777777777777',
      '88888888-8888-4888-8888-888888888888',
    ];
    const grants = [f.grant];
    for (const id of buildIds.slice(1)) {
      grants.push(
        await issueBuildScmGrant({
          env: f.env,
          provider: 'cloudflare-containers',
          owner: {
            environmentId,
            buildId: id,
            allocationId,
            sandboxId: builderCredentialScope(environmentId),
            userId,
          },
          outboundContainerId,
          members: [member('acme/one')],
          now: initialNow,
          deadlineAt,
        })
      );
    }

    for (const [index, id] of buildIds.entries()) {
      f.updateRow({
        id,
        provider_state: JSON.stringify({ format: 1, scm: grants[index] }),
      });
      await expect(
        f.scm.resolveCredential(request(f, { credential: grants[index]!.scm.alias! }))
      ).resolves.toEqual({ credential: 'kgh2.build' });
    }
    f.updateRow({
      id: buildIds[0]!,
      provider_state: JSON.stringify({ format: 1, scm: grants[0] }),
    });
    await expect(
      f.scm.resolveCredential(request(f, { credential: grants[0]!.scm.alias! }))
    ).resolves.toEqual({ credential: 'kgh2.build' });
  });

  it('renews an expired capability once and then serves the renewed state without writing', async () => {
    const f = await setup();
    f.setNow(initialNow + capabilityCacheMs + 1);
    f.broker.mockClear();

    await expect(f.scm.resolveCredential(request(f))).resolves.toEqual({
      credential: 'kgh2.build',
    });
    expect(f.broker).toHaveBeenCalledTimes(1);
    expect(f.store.setProviderState).toHaveBeenCalledTimes(1);
    expect(f.transaction).toHaveBeenCalledTimes(1);

    f.broker.mockClear();
    await expect(f.scm.resolveCredential(request(f))).resolves.toEqual({
      credential: 'kgh2.build',
    });
    expect(f.broker).not.toHaveBeenCalled();
    expect(f.store.setProviderState).toHaveBeenCalledTimes(1);
    expect(f.transaction).toHaveBeenCalledTimes(1);
  });

  it('fences a renewal against concurrent retirement of provider_state', async () => {
    const f = await setup();
    f.setNow(initialNow + capabilityCacheMs + 1);
    let release = () => {};
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    f.broker.mockClear();
    f.broker.mockImplementationOnce(async () => {
      await held;
      return {
        success: true,
        capability: 'kgh2.renewed',
        source: 'installation',
        installationId: '123',
        appType: 'standard',
      };
    });

    const pending = f.scm.resolveCredential(request(f));
    await vi.waitFor(() => expect(f.broker).toHaveBeenCalledTimes(1));
    f.updateRow({ provider_state: JSON.stringify({ format: 1, scm: 'retired' }) });
    release();

    await expect(pending).resolves.toBeNull();
    expect(f.store.setProviderState).not.toHaveBeenCalled();
    expect(f.transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong outbound container', { outboundContainerId: 'other-container' }],
    ['unmanaged credential', { credential: 'unmanaged-credential' }],
    ['malformed managed credential', { credential: 'kcp1.bad' }],
    ['non-https target', { url: 'http://github.com/acme/one.git' }],
    [
      'credential-bearing target',
      { url: ['https://', 'user', ':', 'pass', '@example.test/acme/one.git'].join('') },
    ],
    ['hash-bearing target', { url: 'https://github.com/acme/one.git#fragment' }],
  ] as const)('rejects %s before SQLite reads', async (_name, overrides) => {
    const f = await setup();

    await expect(f.scm.resolveCredential(request(f, overrides))).resolves.toBeNull();
    expect(f.store.activeBuild).not.toHaveBeenCalled();
    expect(f.store.environment).not.toHaveBeenCalled();
    expect(f.store.setProviderState).not.toHaveBeenCalled();
    expect(f.transaction).not.toHaveBeenCalled();
  });

  it('rejects a wrong-scope alias before reading SQLite', async () => {
    const f = await setup();
    const wrongScope = builderCredentialScope('44444444-4444-4444-8444-444444444444');
    const credential = createControlPlaneCredential(wrongScope, 'github');

    await expect(f.scm.resolveCredential(request(f, { credential }))).resolves.toBeNull();
    expect(f.store.activeBuild).not.toHaveBeenCalled();
    expect(f.store.environment).not.toHaveBeenCalled();
  });
});
