import { describe, expect, it, vi } from 'vitest';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import type { Env } from '../types.js';
import type { CheckBuildAuthority } from './build-authority.js';
import { BuildInactiveError, type BuilderRefusal } from './builder-errors.js';
import { createNativeBuildScm } from './native-build-scm.js';
import type { BuildRow } from './store.js';

const ENVIRONMENT_ID = '11111111-1111-4111-8111-111111111111';
const SCOPE = builderCredentialScope(ENVIRONMENT_ID);
const BUILD_ID = '22222222-2222-4222-8222-222222222222';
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
  options: { state?: BuildRow['state']; deletedAt?: number | null } = {}
) {
  const build = {
    id: BUILD_ID,
    revision: 1,
    trigger: 'manual',
    actor_user_id: 'user-1',
    input: INPUT,
    state: options.state ?? 'preparing',
    allocation_id: 'allocation-1',
    created_at: NOW - 1_000,
    deadline_at: NOW + 3_600_000,
  } as unknown as BuildRow;
  const state = { provider: undefined as unknown };
  const store = {
    build: vi.fn((buildId: string) => (buildId === BUILD_ID ? build : null)),
    activeBuild: vi.fn(() => build),
    environment: vi.fn(() => ({
      environmentId: ENVIRONMENT_ID,
      deletedAt: options.deletedAt ?? null,
    })),
    providerState: vi.fn(() => state.provider),
    setProviderState: vi.fn((_buildId: string, value: unknown) => {
      state.provider = value;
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
    now: () => NOW,
  });
  return { scm, store, issue, refuse };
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
        allocationId: 'allocation-1',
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
});
