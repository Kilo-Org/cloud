import { describe, expect, it, vi } from 'vitest';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import type { Env } from '../types.js';
import type { CheckBuildAuthority } from './build-authority.js';
import { BuildInactiveError, type BuilderRefusal } from './builder-errors.js';
import { createNativeBuildScm } from './native-build-scm.js';
import { buildScmGrantSchema } from './scm-credentials.js';
import { buildInputRecordSchema, parseProviderState, type BuildRow } from './store.js';

const ENVIRONMENT_ID = '11111111-1111-4111-8111-111111111111';
const SCOPE = builderCredentialScope(ENVIRONMENT_ID);
const BUILD_ID = '22222222-2222-4222-8222-222222222222';
const ALLOCATION_ID = '55555555-5555-4555-8555-555555555555';
const CONTAINER_ID = 'builder-container';
const NOW = 1_800_000_000_000;

const INPUT = JSON.stringify({
  reference: {
    environmentId: ENVIRONMENT_ID,
    owner: { type: 'organization', id: '33333333-3333-4333-8333-333333333333' },
    configurationRevision: 1,
    repository: { platform: 'github', repoFullName: 'acme/widgets' },
  },
  repoFullName: 'acme/widgets',
  commands: [],
  plainVars: {},
  target: { provider: 'cloudflare-containers', instance: 'standard-3' },
});

const MULTI_INPUT = JSON.stringify({
  reference: {
    environmentId: ENVIRONMENT_ID,
    owner: { type: 'organization', id: '33333333-3333-4333-8333-333333333333' },
    configurationRevision: 1,
    repositories: [
      {
        identity: { platform: 'github', repoFullName: 'acme/widgets' },
        repoFullName: 'acme/widgets',
        leaf: 'widgets',
      },
      {
        identity: { platform: 'github', repoFullName: 'acme/gadgets' },
        repoFullName: 'acme/gadgets',
        leaf: 'gadgets',
      },
    ],
  },
  commands: [],
  plainVars: {},
  target: { provider: 'cloudflare-containers', instance: 'standard-3' },
});

function harness(
  authority: CheckBuildAuthority,
  options: {
    state?: BuildRow['state'];
    deletedAt?: number | null;
    now?: () => number;
    deadlineAt?: number;
    input?: string;
  } = {}
) {
  const build = {
    id: BUILD_ID,
    revision: 1,
    trigger: 'manual',
    actor_user_id: 'user-1',
    input: options.input ?? INPUT,
    state: options.state ?? 'preparing',
    allocation_id: ALLOCATION_ID,
    provider_state: null as string | null,
    created_at: NOW - 1_000,
    deadline_at: options.deadlineAt ?? NOW + 3_600_000,
  } as unknown as BuildRow;
  const store = {
    build: vi.fn((buildId: string) => (buildId === BUILD_ID ? build : null)),
    activeBuild: vi.fn(() => build),
    environment: vi.fn(() => ({
      environmentId: ENVIRONMENT_ID,
      deletedAt: options.deletedAt ?? null,
    })),
    providerState: vi.fn(() => parseProviderState(build.provider_state)),
    setProviderState: vi.fn((_buildId: string, value: unknown) => {
      build.provider_state = value === undefined ? null : JSON.stringify(value);
    }),
  };
  const issue = vi.fn(async () => ({
    success: true as const,
    capability: 'kgh2.synthetic-build',
    source: 'installation' as const,
    installationId: '123',
    appType: 'standard' as const,
  }));
  const refuse = vi.fn<(buildId: string, reason: BuilderRefusal) => Promise<void>>(async () => {});
  const scm = createNativeBuildScm({
    env: {
      SANDBOX_CONTAINERS: { idFromName: () => ({ toString: () => CONTAINER_ID }) },
      GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue },
    } as unknown as Pick<Env, 'SANDBOX_CONTAINERS'> & Partial<Pick<Env, 'GIT_TOKEN_SERVICE'>>,
    store,
    transaction: write => write(),
    environmentId: ENVIRONMENT_ID,
    physicalSandboxId: 'sbx-builder',
    authority,
    refuse,
    now: options.now ?? (() => NOW),
  });
  return { scm, store, issue, refuse, build };
}

async function issuedAlias(h: ReturnType<typeof harness>): Promise<string> {
  const [source] = await h.scm.input(BUILD_ID);
  if (!source?.token) throw new Error('Missing repository alias');
  return source.token;
}

describe('createNativeBuildScm live authority', () => {
  it('refuses and stops the build before issuing repository aliases when authority is denied', async () => {
    const authority = vi.fn<CheckBuildAuthority>(async () => ({
      ok: false as const,
      reason: 'actor_unauthorized' as const,
    }));
    const h = harness(authority);

    await expect(h.scm.input(BUILD_ID)).rejects.toBeInstanceOf(BuildInactiveError);
    expect(authority).toHaveBeenCalledWith(
      expect.objectContaining({
        buildId: BUILD_ID,
        allocationId: ALLOCATION_ID,
        trigger: 'manual',
        actorUserId: 'user-1',
        environmentId: ENVIRONMENT_ID,
      }),
      undefined
    );
    expect(h.refuse).toHaveBeenCalledWith(BUILD_ID, 'actor_unauthorized');
    expect(h.issue).not.toHaveBeenCalled();
    expect(h.store.setProviderState).not.toHaveBeenCalled();
  });

  it('denies the alias and stops the build when live authority is revoked', async () => {
    const authority = vi.fn<CheckBuildAuthority>(async () => ({
      ok: false as const,
      reason: 'configuration_changed' as const,
    }));
    const h = harness(authority);
    const alias = createControlPlaneCredential(SCOPE, 'github');

    await expect(
      h.scm.resolveCredential({
        credential: alias,
        outboundContainerId: CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
        method: 'GET',
      })
    ).resolves.toBeNull();
    expect(h.refuse).toHaveBeenCalledWith(BUILD_ID, 'configuration_changed');
    expect(h.issue).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated aliases before querying live authority', async () => {
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority);
    const request = {
      credential: createControlPlaneCredential(SCOPE, 'github'),
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    };

    await expect(
      h.scm.resolveCredential({ ...request, outboundContainerId: 'another-container' })
    ).resolves.toBeNull();
    await expect(
      h.scm.resolveCredential({
        ...request,
        credential: createControlPlaneCredential(
          builderCredentialScope('44444444-4444-4444-8444-444444444444'),
          'github'
        ),
      })
    ).resolves.toBeNull();
    await expect(
      h.scm.resolveCredential({
        ...request,
        credential: createControlPlaneCredential(SCOPE, 'secret'),
      })
    ).resolves.toBeNull();
    expect(authority).not.toHaveBeenCalled();
    expect(h.refuse).not.toHaveBeenCalled();
    expect(h.store.activeBuild).not.toHaveBeenCalled();
  });

  it('performs one fresh authority check outside the admission queue', async () => {
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority);
    const alias = await issuedAlias(h);
    authority.mockClear();

    await expect(
      h.scm.resolveCredential({
        credential: alias,
        outboundContainerId: CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
        method: 'GET',
      })
    ).resolves.toEqual({ credential: 'kgh2.synthetic-build' });
    expect(authority).toHaveBeenCalledTimes(1);
    expect(authority.mock.calls[0]?.[1]).toEqual({ fresh: true });
  });

  it('reads each active build row once per admission without extra row or state queries', async () => {
    const authority = vi.fn<CheckBuildAuthority>(async (_subject, options) =>
      options?.fresh
        ? { ok: false as const, reason: 'actor_unauthorized' as const }
        : { ok: true as const }
    );
    const h = harness(authority);
    const alias = await issuedAlias(h);
    h.store.activeBuild.mockClear();
    h.store.build.mockClear();
    h.store.providerState.mockClear();

    await expect(
      h.scm.resolveCredential({
        credential: alias,
        outboundContainerId: CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
        method: 'GET',
      })
    ).resolves.toBeNull();
    expect(h.store.activeBuild).toHaveBeenCalledTimes(1);
    expect(h.store.build).not.toHaveBeenCalled();
    expect(h.store.providerState).not.toHaveBeenCalled();
  });

  it('reads one build row and parses each cached input and cell once per cached admission', async () => {
    let current = NOW;
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority, { now: () => current });
    const alias = await issuedAlias(h);
    current += 60_000;
    h.store.activeBuild.mockClear();
    h.store.build.mockClear();
    h.store.providerState.mockClear();
    h.store.setProviderState.mockClear();
    const inputParse = vi.spyOn(buildInputRecordSchema, 'parse');
    const grantParse = vi.spyOn(buildScmGrantSchema, 'parse');
    const originalParse = JSON.parse;
    let providerStateParses = 0;
    const jsonParse = vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      if (typeof text === 'string' && text.includes('"format":1')) providerStateParses += 1;
      return originalParse(text, reviver);
    });
    try {
      await expect(
        h.scm.resolveCredential({
          credential: alias,
          outboundContainerId: CONTAINER_ID,
          url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
          method: 'GET',
        })
      ).resolves.toEqual({ credential: 'kgh2.synthetic-build' });
      expect(h.store.activeBuild).toHaveBeenCalledTimes(1);
      expect(h.store.build).toHaveBeenCalledTimes(1);
      expect(h.store.providerState).not.toHaveBeenCalled();
      expect(h.store.setProviderState).not.toHaveBeenCalled();
      expect(inputParse).toHaveBeenCalledTimes(1);
      expect(grantParse).not.toHaveBeenCalled();
      expect(providerStateParses).toBe(1);
    } finally {
      jsonParse.mockRestore();
      inputParse.mockRestore();
      grantParse.mockRestore();
    }
  });

  it('expires cached parsed inputs after the cache TTL', async () => {
    let current = NOW;
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority, { now: () => current });
    const alias = await issuedAlias(h);
    const request = {
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    };
    const inputParse = vi.spyOn(buildInputRecordSchema, 'parse');
    try {
      current += 60_000;
      await expect(h.scm.resolveCredential(request)).resolves.toEqual({
        credential: 'kgh2.synthetic-build',
      });
      expect(inputParse).toHaveBeenCalledTimes(1);
      current += 1_000;
      await expect(h.scm.resolveCredential(request)).resolves.toEqual({
        credential: 'kgh2.synthetic-build',
      });
      expect(inputParse).toHaveBeenCalledTimes(1);
      current += 60_000;
      await expect(h.scm.resolveCredential(request)).resolves.toEqual({
        credential: 'kgh2.synthetic-build',
      });
      expect(inputParse).toHaveBeenCalledTimes(2);
    } finally {
      inputParse.mockRestore();
    }
  });

  it('drops a cached cell when provider state is cleared', async () => {
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority);
    const alias = await issuedAlias(h);
    const request = {
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    };
    await expect(h.scm.resolveCredential(request)).resolves.toEqual({
      credential: 'kgh2.synthetic-build',
    });
    const granted = h.build.provider_state;
    h.build.provider_state = null;
    await expect(h.scm.resolveCredential(request)).resolves.toBeNull();
    h.build.provider_state = granted;

    const originalParse = JSON.parse;
    let providerStateParses = 0;
    const jsonParse = vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      if (typeof text === 'string' && text.includes('"format":1')) providerStateParses += 1;
      return originalParse(text, reviver);
    });
    try {
      await expect(h.scm.resolveCredential(request)).resolves.toEqual({
        credential: 'kgh2.synthetic-build',
      });
      expect(providerStateParses).toBe(1);
    } finally {
      jsonParse.mockRestore();
    }
  });

  it('validates and persists a renewed grant, then skips the write when it is current', async () => {
    let current = NOW;
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority, {
      now: () => current,
      deadlineAt: NOW + 4 * 60 * 60 * 1_000,
    });
    const alias = await issuedAlias(h);
    h.issue.mockClear();
    h.store.setProviderState.mockClear();
    const request = {
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    };
    const grantParse = vi.spyOn(buildScmGrantSchema, 'parse');
    try {
      current += 3 * 60 * 60 * 1_000 + 1_000;
      await expect(h.scm.resolveCredential(request)).resolves.toEqual({
        credential: 'kgh2.synthetic-build',
      });
      expect(h.issue).toHaveBeenCalledOnce();
      expect(grantParse).toHaveBeenCalledOnce();
      expect(h.store.setProviderState).toHaveBeenCalledOnce();

      await expect(h.scm.resolveCredential(request)).resolves.toEqual({
        credential: 'kgh2.synthetic-build',
      });
      expect(h.issue).toHaveBeenCalledOnce();
      expect(grantParse).toHaveBeenCalledOnce();
      expect(h.store.setProviderState).toHaveBeenCalledOnce();
    } finally {
      grantParse.mockRestore();
    }
  });

  it('does not rewrite provider state when cached credentials resolve to the same grant', async () => {
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority);
    const alias = await issuedAlias(h);
    h.store.setProviderState.mockClear();

    await expect(
      h.scm.resolveCredential({
        credential: alias,
        outboundContainerId: CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
        method: 'GET',
      })
    ).resolves.toEqual({ credential: 'kgh2.synthetic-build' });
    expect(h.store.setProviderState).not.toHaveBeenCalled();
  });

  it('rejects a renewed grant when the build stops during fresh authority revalidation', async () => {
    const authority = vi.fn<CheckBuildAuthority>(async (_subject, options) => {
      if (options?.fresh) h.build.state = 'canceled';
      return { ok: true as const };
    });
    const h = harness(authority);
    const alias = await issuedAlias(h);
    h.store.setProviderState.mockClear();

    await expect(
      h.scm.resolveCredential({
        credential: alias,
        outboundContainerId: CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
        method: 'GET',
      })
    ).rejects.toBeInstanceOf(BuildInactiveError);
    expect(h.store.setProviderState).not.toHaveBeenCalled();
  });

  it('rejects an unchanged renewal when the build retires during fresh authority revalidation', async () => {
    const authority = vi.fn<CheckBuildAuthority>(async (_subject, options) => {
      if (options?.fresh) {
        h.build.provider_state = JSON.stringify({ format: 1, scm: 'retired' });
      }
      return { ok: true as const };
    });
    const h = harness(authority);
    const alias = await issuedAlias(h);
    h.store.setProviderState.mockClear();

    await expect(
      h.scm.resolveCredential({
        credential: alias,
        outboundContainerId: CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
        method: 'GET',
      })
    ).rejects.toBeInstanceOf(BuildInactiveError);
    expect(h.store.setProviderState).not.toHaveBeenCalled();
  });

  it('does not refuse the build with the late answer of an expired admission', async () => {
    let answerLate: (verdict: { ok: false; reason: BuilderRefusal }) => void = () => {};
    let stalled = false;
    const freshAuthority = Promise.withResolvers<void>();
    const authority = vi.fn<CheckBuildAuthority>(async (_subject, options) => {
      if (options?.fresh) {
        stalled = true;
        const late = new Promise<{ ok: false; reason: BuilderRefusal }>(resolve => {
          answerLate = resolve;
        });
        freshAuthority.resolve();
        return await late;
      }
      return { ok: true as const };
    });
    const h = harness(authority);
    const alias = await issuedAlias(h);
    h.refuse.mockClear();
    h.store.setProviderState.mockClear();

    vi.useFakeTimers();
    try {
      const expired = h.scm
        .resolveCredential({
          credential: alias,
          outboundContainerId: CONTAINER_ID,
          url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
          method: 'GET',
        })
        .catch((error: unknown) => error);
      await freshAuthority.promise;
      expect(stalled).toBe(true);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await expired).toBeInstanceOf(Error);
      answerLate({ ok: false, reason: 'actor_unauthorized' });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.refuse).not.toHaveBeenCalled();
      expect(h.store.setProviderState).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves concurrently while a broker refresh is pending and keeps the newer grant', async () => {
    let current = NOW;
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority, {
      now: () => current,
      deadlineAt: NOW + 5 * 3_600_000,
    });
    const alias = await issuedAlias(h);
    authority.mockClear();
    h.store.setProviderState.mockClear();
    const firstStarted = Promise.withResolvers<void>();
    const firstBroker = Promise.withResolvers<Awaited<ReturnType<typeof h.issue>>>();
    let issueCalls = 0;
    h.issue.mockImplementation(async () => {
      issueCalls += 1;
      if (issueCalls === 1) {
        firstStarted.resolve();
        return await firstBroker.promise;
      }
      return {
        success: true as const,
        capability: 'kgh2.second-build',
        source: 'installation' as const,
        installationId: '123',
        appType: 'standard' as const,
      };
    });
    current += 3 * 60 * 60 * 1_000 + 1_000;
    const request = {
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    };

    const first = h.scm.resolveCredential(request);
    await firstStarted.promise;
    await expect(h.scm.resolveCredential(request)).resolves.toEqual({
      credential: 'kgh2.second-build',
    });
    firstBroker.resolve({
      success: true as const,
      capability: 'kgh2.first-build',
      source: 'installation' as const,
      installationId: '123',
      appType: 'standard' as const,
    });
    await expect(first).resolves.toEqual({ credential: 'kgh2.second-build' });
    expect(authority).toHaveBeenCalledTimes(2);
    for (const call of authority.mock.calls) expect(call[1]).toEqual({ fresh: true });
    expect(h.store.setProviderState).toHaveBeenCalledOnce();
    expect(h.build.provider_state).toContain('kgh2.second-build');
  });

  it('resolves concurrently while fresh authority is pending and reconciles a newer grant', async () => {
    let current = NOW;
    const firstAuthorityStarted = Promise.withResolvers<void>();
    const firstAuthority = Promise.withResolvers<{ ok: true }>();
    let authorityCalls = 0;
    const authority = vi.fn<CheckBuildAuthority>(async (_subject, options) => {
      if (!options?.fresh) return { ok: true as const };
      authorityCalls += 1;
      if (authorityCalls === 1) {
        firstAuthorityStarted.resolve();
        return await firstAuthority.promise;
      }
      return { ok: true as const };
    });
    const h = harness(authority, {
      now: () => current,
      deadlineAt: NOW + 5 * 3_600_000,
    });
    const alias = await issuedAlias(h);
    authority.mockClear();
    authorityCalls = 0;
    h.store.setProviderState.mockClear();
    h.issue.mockImplementation(async () => ({
      success: true as const,
      capability: 'kgh2.second-build',
      source: 'installation' as const,
      installationId: '123',
      appType: 'standard' as const,
    }));
    const request = {
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    };

    const first = h.scm.resolveCredential(request);
    await firstAuthorityStarted.promise;
    current += 3 * 60 * 60 * 1_000 + 1_000;
    await expect(h.scm.resolveCredential(request)).resolves.toEqual({
      credential: 'kgh2.second-build',
    });
    firstAuthority.resolve({ ok: true });
    await expect(first).resolves.toEqual({ credential: 'kgh2.second-build' });
    expect(authority).toHaveBeenCalledTimes(2);
    for (const call of authority.mock.calls) expect(call[1]).toEqual({ fresh: true });
    expect(h.store.setProviderState).toHaveBeenCalledOnce();
    expect(h.build.provider_state).toContain('kgh2.second-build');
  });

  it.each([
    [
      'canceled',
      (build: BuildRow): void => {
        build.state = 'canceled';
      },
    ],
    [
      'retired',
      (build: BuildRow): void => {
        build.provider_state = JSON.stringify({ format: 1, scm: 'retired' });
      },
    ],
  ] as const)(
    'rejects a resolution when the build becomes %s during a broker refresh',
    async (_kind, change) => {
      let current = NOW;
      const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
      const h = harness(authority, {
        now: () => current,
        deadlineAt: NOW + 5 * 3_600_000,
      });
      const alias = await issuedAlias(h);
      h.store.setProviderState.mockClear();
      const brokerStarted = Promise.withResolvers<void>();
      const broker = Promise.withResolvers<Awaited<ReturnType<typeof h.issue>>>();
      h.issue.mockImplementation(async () => {
        brokerStarted.resolve();
        return await broker.promise;
      });
      current += 3 * 60 * 60 * 1_000 + 1_000;
      const pending = h.scm.resolveCredential({
        credential: alias,
        outboundContainerId: CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
        method: 'GET',
      });
      await brokerStarted.promise;
      change(h.build);
      broker.resolve({
        success: true as const,
        capability: 'kgh2.renewed',
        source: 'installation' as const,
        installationId: '123',
        appType: 'standard' as const,
      });
      await expect(pending).rejects.toBeInstanceOf(BuildInactiveError);
      expect(h.store.setProviderState).not.toHaveBeenCalled();
    }
  );

  it('merges concurrent renewals of different repositories in a multi-repository grant', async () => {
    let current = NOW;
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority, {
      input: MULTI_INPUT,
      now: () => current,
      deadlineAt: NOW + 5 * 3_600_000,
    });
    const alias = await issuedAlias(h);
    h.store.setProviderState.mockClear();

    const capabilityFor = new Map<string, string>();
    const countFor = new Map<string, number>();
    const pending = new Set(['acme/widgets', 'acme/gadgets']);
    const starts = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
    const releases = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
    for (const repo of pending) {
      starts.set(repo, Promise.withResolvers<void>());
      releases.set(repo, Promise.withResolvers<void>());
    }
    h.issue.mockImplementation(async (params?: { githubRepo?: string }) => {
      const repo = params?.githubRepo ?? 'acme/widgets';
      const count = (countFor.get(repo) ?? 0) + 1;
      countFor.set(repo, count);
      const capability = `kgh2.${repo.replace('/', '-')}-${count}`;
      capabilityFor.set(repo, capability);
      if (pending.delete(repo)) {
        starts.get(repo)?.resolve();
        await releases.get(repo)?.promise;
      }
      return {
        success: true as const,
        capability,
        source: 'installation' as const,
        installationId: '123',
        appType: 'standard' as const,
      };
    });
    current += 3 * 60 * 60 * 1_000 + 1_000;

    const first = h.scm.resolveCredential({
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    });
    const second = h.scm.resolveCredential({
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/gadgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    });
    await Promise.all([starts.get('acme/widgets')?.promise, starts.get('acme/gadgets')?.promise]);
    const widgetCapability = capabilityFor.get('acme/widgets');
    releases.get('acme/widgets')?.resolve();
    await expect(first).resolves.toEqual({ credential: widgetCapability });
    releases.get('acme/gadgets')?.resolve();
    const secondResult = await second;
    expect(secondResult).not.toBeNull();

    const granted = JSON.parse(h.build.provider_state ?? 'null').scm;
    expect(granted.scm.capability.credential).toBe(widgetCapability);
    expect(granted.additionalRepositories[0].scm.capability.credential).toBe(
      secondResult?.credential
    );
    expect(granted.additionalRepositories[0].scm.capability.credential).toMatch(
      /^kgh2\.acme-gadgets-/
    );
  });

  it('ignores a late broker response after the operation expires', async () => {
    let current = NOW;
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority, {
      now: () => current,
      deadlineAt: NOW + 5 * 3_600_000,
    });
    const alias = await issuedAlias(h);
    authority.mockClear();
    h.store.setProviderState.mockClear();
    h.refuse.mockClear();
    const brokerStarted = Promise.withResolvers<void>();
    const broker = Promise.withResolvers<Awaited<ReturnType<typeof h.issue>>>();
    h.issue.mockImplementation(async () => {
      brokerStarted.resolve();
      return await broker.promise;
    });
    current += 3 * 60 * 60 * 1_000 + 1_000;

    vi.useFakeTimers();
    try {
      const pending = h.scm
        .resolveCredential({
          credential: alias,
          outboundContainerId: CONTAINER_ID,
          url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
          method: 'GET',
        })
        .catch((error: unknown) => error);
      await brokerStarted.promise;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await pending).toBeInstanceOf(Error);
      broker.resolve({
        success: true as const,
        capability: 'kgh2.renewed',
        source: 'installation' as const,
        installationId: '123',
        appType: 'standard' as const,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(authority).not.toHaveBeenCalled();
      expect(h.refuse).not.toHaveBeenCalled();
      expect(h.store.setProviderState).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
