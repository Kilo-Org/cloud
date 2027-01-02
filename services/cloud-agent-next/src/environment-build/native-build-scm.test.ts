import { describe, expect, it, vi } from 'vitest';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import type { Env } from '../types.js';
import type { CheckBuildAuthority } from './build-authority.js';
import { BuildInactiveError, type BuilderRefusal } from './builder-errors.js';
import { createNativeBuildScm } from './native-build-scm.js';
import { buildScmGrantSchema, type BuildScmGrant } from './scm-credentials.js';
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
        identity: { platform: 'github', repoFullName: 'acme/one' },
        repoFullName: 'acme/one',
        leaf: 'one',
      },
      {
        identity: { platform: 'github', repoFullName: 'acme/two' },
        repoFullName: 'acme/two',
        leaf: 'two',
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

async function waitForCondition(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise(resolve => setImmediate(resolve));
  }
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

  it('performs exactly one fresh authority check outside the admission queue', async () => {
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

  it('admits an independent request while fresh authority is stalled', async () => {
    const firstAuthority = Promise.withResolvers<{ ok: true }>();
    let freshCalls = 0;
    const authority = vi.fn<CheckBuildAuthority>(async (_subject, options) => {
      if (options?.fresh) {
        freshCalls += 1;
        if (freshCalls === 1) return await firstAuthority.promise;
      }
      return { ok: true as const };
    });
    const h = harness(authority);
    const alias = await issuedAlias(h);
    const request = {
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    };

    const first = h.scm.resolveCredential(request);
    await vi.waitFor(() => expect(freshCalls).toBe(1));
    await expect(h.scm.resolveCredential(request)).resolves.toEqual({
      credential: 'kgh2.synthetic-build',
    });
    expect(freshCalls).toBe(2);
    firstAuthority.resolve({ ok: true });
    await expect(first).resolves.toEqual({ credential: 'kgh2.synthetic-build' });
  });

  it('does not refuse a replacement build with a late authority denial', async () => {
    const verdict = Promise.withResolvers<{ ok: false; reason: BuilderRefusal }>();
    const started = Promise.withResolvers<void>();
    const authority = vi.fn<CheckBuildAuthority>(async (_subject, options) => {
      if (options?.fresh) {
        started.resolve();
        return await verdict.promise;
      }
      return { ok: true as const };
    });
    const h = harness(authority);
    const alias = await issuedAlias(h);
    h.refuse.mockClear();

    const pending = h.scm.resolveCredential({
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    });
    await started.promise;
    h.store.activeBuild.mockReturnValue({
      ...h.build,
      id: '66666666-6666-4666-8666-666666666666',
      allocation_id: '77777777-7777-4777-8777-777777777777',
    });
    verdict.resolve({ ok: false, reason: 'actor_unauthorized' });

    await expect(pending).resolves.toBeNull();
    expect(h.refuse).not.toHaveBeenCalled();
  });

  it('rejects a stale credential and write when the build retires during broker refresh', async () => {
    let current = NOW;
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority, { now: () => current, deadlineAt: NOW + 4 * 60 * 60 * 1_000 });
    const alias = await issuedAlias(h);
    const issue = h.issue.getMockImplementation()!;
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    h.issue.mockClear();
    h.issue.mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      return issue();
    });
    current += 3 * 60 * 60 * 1_000 + 1_000;

    const pending = h.scm.resolveCredential({
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    });
    await started.promise;
    h.scm.retireScm(BUILD_ID);
    h.store.setProviderState.mockClear();
    gate.resolve();

    await expect(pending).rejects.toBeInstanceOf(BuildInactiveError);
    expect(h.store.setProviderState).not.toHaveBeenCalled();
    expect(parseProviderState(h.build.provider_state)).toEqual({ format: 1, scm: 'retired' });
  });

  it('denies a credential that expires while fresh authority is checked', async () => {
    let current = NOW;
    const authority = vi.fn<CheckBuildAuthority>(async (_subject, options) => {
      if (options?.fresh) current += 3 * 60 * 60 * 1_000;
      return { ok: true as const };
    });
    const h = harness(authority, { now: () => current, deadlineAt: NOW + 4 * 60 * 60 * 1_000 });
    const alias = await issuedAlias(h);
    h.store.setProviderState.mockClear();

    await expect(
      h.scm.resolveCredential({
        credential: alias,
        outboundContainerId: CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
        method: 'GET',
      })
    ).resolves.toBeNull();
    expect(h.store.setProviderState).not.toHaveBeenCalled();
  });

  it('reconciles concurrent refreshes of different repositories without overwriting either', async () => {
    let current = NOW;
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority, {
      input: MULTI_INPUT,
      now: () => current,
      deadlineAt: NOW + 3_600_000,
    });
    const counts = new Map<string, number>();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    h.issue.mockImplementation(async (params?: { githubRepo?: string }) => {
      const repo = params?.githubRepo ?? '';
      const count = (counts.get(repo) ?? 0) + 1;
      counts.set(repo, count);
      if (repo === 'acme/one' && count === 2) {
        started.resolve();
        await gate.promise;
      }
      const name = repo === 'acme/one' ? 'one' : 'two';
      return {
        success: true as const,
        capability: `kgh2.synthetic-${name}-${count === 1 ? 'initial' : 'refreshed'}`,
        source: 'installation' as const,
        installationId: '123',
        appType: 'standard' as const,
      };
    });
    const alias = await issuedAlias(h);
    const state = parseProviderState(h.build.provider_state) as {
      format: 1;
      scm: BuildScmGrant;
    };
    state.scm.scm.capability!.expiresAt = NOW + 10;
    state.scm.additionalRepositories![0].scm.capability!.expiresAt = NOW + 10;
    h.build.provider_state = JSON.stringify(state);
    current = NOW + 100;
    authority.mockClear();

    const requestFor = (repo: string) => ({
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: `https://api.github.com/repos/${repo}/issues`,
      method: 'GET',
    });
    const first = h.scm.resolveCredential(requestFor('acme/one'));
    await started.promise;
    await expect(h.scm.resolveCredential(requestFor('acme/two'))).resolves.toEqual({
      credential: 'kgh2.synthetic-two-refreshed',
    });
    const afterSecond = (
      parseProviderState(h.build.provider_state) as { format: 1; scm: BuildScmGrant }
    ).scm;
    expect(afterSecond.additionalRepositories?.[0]?.scm.capability?.credential).toBe(
      'kgh2.synthetic-two-refreshed'
    );
    gate.resolve();
    await expect(first).resolves.toEqual({ credential: 'kgh2.synthetic-one-refreshed' });
    const final = (parseProviderState(h.build.provider_state) as { format: 1; scm: BuildScmGrant })
      .scm;
    expect(final.scm.capability?.credential).toBe('kgh2.synthetic-one-refreshed');
    expect(final.additionalRepositories?.[0]?.scm.capability?.credential).toBe(
      'kgh2.synthetic-two-refreshed'
    );
    expect(counts.get('acme/one')).toBe(3);
    expect(counts.get('acme/two')).toBe(2);
    expect(authority).toHaveBeenCalledTimes(3);
    expect(authority.mock.calls.every(call => call[1]?.fresh)).toBe(true);
  });

  it('checks live authority and stops the build when credential resolution fails', async () => {
    let current = NOW;
    const authority = vi.fn<CheckBuildAuthority>(async (_subject, options) =>
      options?.fresh
        ? { ok: false as const, reason: 'actor_unauthorized' as const }
        : { ok: true as const }
    );
    const h = harness(authority, { now: () => current, deadlineAt: NOW + 4 * 60 * 60 * 1_000 });
    const alias = await issuedAlias(h);
    authority.mockClear();
    h.issue.mockRejectedValueOnce(new Error('broker unavailable'));
    current += 3 * 60 * 60 * 1_000 + 1_000;

    await expect(
      h.scm.resolveCredential({
        credential: alias,
        outboundContainerId: CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
        method: 'GET',
      })
    ).resolves.toBeNull();
    expect(authority).toHaveBeenCalledWith(expect.anything(), { fresh: true });
    expect(h.refuse).toHaveBeenCalledWith(BUILD_ID, 'actor_unauthorized');
  });

  it('bounds concurrent external authority checks per Durable Object', async () => {
    let active = 0;
    let peak = 0;
    const release = Promise.withResolvers<void>();
    const authority = vi.fn<CheckBuildAuthority>(async (_subject, options) => {
      if (options?.fresh) {
        active += 1;
        peak = Math.max(peak, active);
        await release.promise;
        active -= 1;
      }
      return { ok: true as const };
    });
    const h = harness(authority);
    const alias = await issuedAlias(h);
    const request = {
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    };
    const pending = Array.from({ length: 24 }, () => h.scm.resolveCredential(request));
    try {
      await vi.waitFor(() => expect(active).toBeGreaterThan(1));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(peak).toBeLessThanOrEqual(8);
    } finally {
      release.resolve();
    }
    await expect(Promise.all(pending)).resolves.toHaveLength(24);
  });

  it('bounds concurrent broker renewals per Durable Object', async () => {
    let current = NOW;
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority, { now: () => current, deadlineAt: NOW + 4 * 60 * 60 * 1_000 });
    const alias = await issuedAlias(h);
    const issue = h.issue.getMockImplementation()!;
    let active = 0;
    let peak = 0;
    const release = Promise.withResolvers<void>();
    h.issue.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await release.promise;
      active -= 1;
      return issue();
    });
    current += 3 * 60 * 60 * 1_000 + 1_000;
    const request = {
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    };
    const pending = Array.from({ length: 24 }, () => h.scm.resolveCredential(request));
    try {
      await vi.waitFor(() => expect(active).toBeGreaterThan(1));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(peak).toBeLessThanOrEqual(8);
    } finally {
      release.resolve();
    }
    await expect(Promise.all(pending)).resolves.toHaveLength(24);
  });

  it('keeps a timed-out admission slot until its authority check settles', async () => {
    const releases = Array.from({ length: 8 }, () => Promise.withResolvers<void>());
    let calls = 0;
    let active = 0;
    let peak = 0;
    const authority = vi.fn<CheckBuildAuthority>(async (_subject, options) => {
      if (options?.fresh) {
        const index = calls++;
        active += 1;
        peak = Math.max(peak, active);
        if (index < 8) await releases[index]!.promise;
        active -= 1;
      }
      return { ok: true as const };
    });
    const h = harness(authority);
    const alias = await issuedAlias(h);
    h.build.provider_state = null;
    const request = {
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const stalled = Array.from({ length: 8 }, () =>
        h.scm.resolveCredential(request).catch(error => error)
      );
      await waitForCondition(() => calls === 8);
      expect(active).toBe(8);
      await vi.advanceTimersByTimeAsync(15_000);
      await Promise.all(stalled);

      const next = h.scm.resolveCredential(request);
      await Promise.all(
        Array.from({ length: 20 }, () => new Promise<void>(resolve => setImmediate(resolve)))
      );
      expect(calls).toBe(8);
      expect(active).toBe(8);

      for (const release of releases) release.resolve();
      await expect(next).resolves.toBeNull();
      expect(peak).toBe(8);
    } finally {
      for (const release of releases) release.resolve();
      vi.useRealTimers();
    }
  });
});
