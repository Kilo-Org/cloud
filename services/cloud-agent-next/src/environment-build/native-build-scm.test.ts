import { describe, expect, it, vi } from 'vitest';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import type { Env } from '../types.js';
import type { CheckBuildAuthority } from './build-authority.js';
import { BuildInactiveError, type BuilderRefusal } from './builder-errors.js';
import { createNativeBuildScm, NATIVE_BUILD_SCM_CACHE_TTL_MS } from './native-build-scm.js';
import { parseProviderState, type BuildRow } from './store.js';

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

function harness(
  authority: CheckBuildAuthority,
  options: { state?: BuildRow['state']; deletedAt?: number | null; now?: () => number } = {}
) {
  const build = {
    id: BUILD_ID,
    revision: 1,
    trigger: 'manual',
    actor_user_id: 'user-1',
    input: INPUT,
    state: options.state ?? 'preparing',
    allocation_id: ALLOCATION_ID,
    provider_state: null as string | null,
    created_at: NOW - 1_000,
    deadline_at: NOW + 3_600_000,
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

  it('checks live authority once outside the admission queue and revalidates once inside', async () => {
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
    expect(authority).toHaveBeenCalledTimes(2);
    expect(authority.mock.calls[0]?.[1]).toBeUndefined();
    expect(authority.mock.calls[1]?.[1]).toEqual({ fresh: true });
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

  it('reuses parsed input and state while avoiding extra store reads on unchanged credentials', async () => {
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority);
    const alias = await issuedAlias(h);
    const request = {
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    };
    h.store.build.mockClear();
    h.store.providerState.mockClear();
    h.store.setProviderState.mockClear();
    const parse = vi.spyOn(JSON, 'parse');
    try {
      await expect(h.scm.resolveCredential(request)).resolves.toEqual({
        credential: 'kgh2.synthetic-build',
      });
      expect(parse).toHaveBeenCalledTimes(2);
      expect(h.store.build).toHaveBeenCalledTimes(1);
      expect(h.store.providerState).not.toHaveBeenCalled();
      expect(h.store.setProviderState).not.toHaveBeenCalled();

      parse.mockClear();
      h.store.build.mockClear();
      await expect(h.scm.resolveCredential(request)).resolves.toEqual({
        credential: 'kgh2.synthetic-build',
      });
      expect(parse).not.toHaveBeenCalled();
      expect(h.store.build).toHaveBeenCalledTimes(1);
      expect(h.store.providerState).not.toHaveBeenCalled();
      expect(h.store.setProviderState).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it('expires cached parsed state at the injected TTL boundary', async () => {
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    let now = NOW;
    const h = harness(authority, { now: () => now });
    const alias = await issuedAlias(h);
    const request = {
      credential: alias,
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    };
    await h.scm.resolveCredential(request);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      now += NATIVE_BUILD_SCM_CACHE_TTL_MS - 1;
      await h.scm.resolveCredential(request);
      expect(parse).not.toHaveBeenCalled();
      now += 1;
      await h.scm.resolveCredential(request);
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      parse.mockRestore();
    }
  });

  it('rejects non-HTTPS and credential-bearing URLs before live authority or store reads', async () => {
    const authority = vi.fn<CheckBuildAuthority>(async () => ({ ok: true as const }));
    const h = harness(authority);
    const alias = await issuedAlias(h);
    authority.mockClear();
    h.store.activeBuild.mockClear();
    h.store.build.mockClear();
    h.store.providerState.mockClear();
    const withUserinfo = new URL(
      'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack'
    );
    withUserinfo.username = 'synthetic-user';
    withUserinfo.password = 'synthetic-secret';
    const requests = [
      'http://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      withUserinfo.href,
      'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack#fragment',
      'not a url',
    ];
    for (const url of requests) {
      await expect(
        h.scm.resolveCredential({
          credential: alias,
          outboundContainerId: CONTAINER_ID,
          url,
          method: 'GET',
        })
      ).resolves.toBeNull();
    }
    expect(authority).not.toHaveBeenCalled();
    expect(h.store.activeBuild).not.toHaveBeenCalled();
    expect(h.store.build).not.toHaveBeenCalled();
    expect(h.store.providerState).not.toHaveBeenCalled();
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
});
