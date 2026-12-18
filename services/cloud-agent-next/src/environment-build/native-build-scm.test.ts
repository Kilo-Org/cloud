import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import type { Env } from '../types.js';
import { createBuildAuthorityChecker } from './build-authority.js';
import type { BuilderRefusal } from './builder-errors.js';
import { createNativeBuildScm } from './native-build-scm.js';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import { issueBuildScmGrant, type BuildScmGrant } from './scm-credentials.js';
import type { BuildInputRecord, BuildRow } from './store.js';
import type { EnvironmentActorAccess } from './access.js';

const ENVIRONMENT_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const BUILD_ID = '33333333-3333-4333-8333-333333333333';
const ALLOCATION_ID = '44444444-4444-4444-8444-444444444444';
const SCOPE = builderCredentialScope(ENVIRONMENT_ID);
const CONTAINER_ID = 'builder-container';
const NOW = 1_800_000_000_000;
const DEADLINE = NOW + 24 * 60 * 60_000;

const INPUT: BuildInputRecord = {
  reference: {
    environmentId: ENVIRONMENT_ID,
    owner: { type: 'organization', id: ORG_ID },
    configurationRevision: 1,
    repository: { platform: 'github', repoFullName: 'acme/widgets' },
  },
  repoFullName: 'acme/widgets',
  commands: [],
  plainVars: {},
  target: { provider: 'cloudflare-containers', instance: 'standard-3' },
};

function makeEnv(issue?: ReturnType<typeof vi.fn>): Env {
  return {
    SANDBOX_CONTAINERS: { idFromName: () => ({ toString: () => CONTAINER_ID }) },
    ...(issue ? { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } } : {}),
  } as unknown as Env;
}

function makeBuild(overrides: Partial<BuildRow> = {}): BuildRow {
  return {
    id: BUILD_ID,
    input: JSON.stringify(INPUT),
    state: 'preparing',
    allocation_id: ALLOCATION_ID,
    actor_user_id: 'user-1',
    trigger: 'manual',
    revision: 1,
    created_at: NOW - 1_000,
    deadline_at: DEADLINE,
    ...overrides,
  } as BuildRow;
}

async function makeGrant(issue = vi.fn()): Promise<BuildScmGrant> {
  return issueBuildScmGrant({
    env: {
      GIT_TOKEN_SERVICE: {
        issueGitHubSessionCapability: issue.mockImplementation(async () => ({
          success: true as const,
          capability: 'kgh2.synthetic-build',
          source: 'installation' as const,
          installationId: '123',
          appType: 'standard' as const,
        })),
      },
    } as unknown as Env,
    provider: 'cloudflare-containers',
    owner: {
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
      allocationId: ALLOCATION_ID,
      sandboxId: SCOPE,
      userId: 'user-1',
      orgId: ORG_ID,
    },
    outboundContainerId: CONTAINER_ID,
    members: [
      {
        identity: { platform: 'github', repoFullName: 'acme/widgets' },
        repoFullName: 'acme/widgets',
        leaf: 'widgets',
      },
    ],
    now: NOW,
    deadlineAt: DEADLINE,
  });
}

function setup(options: {
  grant: BuildScmGrant;
  reference: (environmentId: string) => Promise<EnvironmentReference | null>;
  actorAccess: (
    owner: EnvironmentReference['owner'],
    userId: string
  ) => Promise<EnvironmentActorAccess>;
  onSetProviderState?: (value: unknown) => void;
  issue?: ReturnType<typeof vi.fn>;
}) {
  const state = {
    build: makeBuild(),
    providerState: { format: 1, scm: options.grant } as unknown,
  };
  const store = {
    build: vi.fn((buildId: string) => (buildId === state.build.id ? state.build : null)),
    activeBuild: vi.fn(() => state.build),
    environment: vi.fn(() => ({ environmentId: ENVIRONMENT_ID, deletedAt: null })),
    providerState: vi.fn(() => state.providerState),
    setProviderState: vi.fn((_buildId: string, value: unknown) => {
      state.providerState = value;
      options.onSetProviderState?.(value);
    }),
  };
  const refuse = vi.fn(async (_buildId: string, _reason: BuilderRefusal) => {});
  const scm = createNativeBuildScm({
    env: makeEnv(options.issue),
    store,
    transaction: write => write(),
    environmentId: ENVIRONMENT_ID,
    physicalSandboxId: 'sbx-builder',
    authority: createBuildAuthorityChecker({
      reference: options.reference,
      actorAccess: options.actorAccess,
    }),
    refuse,
    now: () => NOW,
  });
  return { scm, store, state, refuse };
}

function request(
  credential: string,
  overrides: { outboundContainerId?: string; url?: string } = {}
) {
  return {
    credential,
    outboundContainerId: overrides.outboundContainerId ?? CONTAINER_ID,
    url: overrides.url ?? 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
    method: 'GET',
  };
}

const reference = async () => ({ ...INPUT.reference }) as EnvironmentReference;

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('createNativeBuildScm live authority', () => {
  it('rejects wrong scope, wrong container, unknown alias, and inactive builds before PostgreSQL', async () => {
    const grant = await makeGrant();
    const referenceSpy = vi.fn(reference);
    const actorAccess = vi.fn(async (): Promise<EnvironmentActorAccess> => 'manage');
    const { scm, state } = setup({ grant, reference: referenceSpy, actorAccess });
    const alias = grant.scm!.alias!;

    const wrongScope = createControlPlaneCredential(builderCredentialScope(ORG_ID), 'github');
    await expect(scm.resolveCredential(request(wrongScope))).resolves.toBeNull();
    await expect(
      scm.resolveCredential(request(alias, { outboundContainerId: 'other-container' }))
    ).resolves.toBeNull();
    await expect(
      scm.resolveCredential(request(createControlPlaneCredential(SCOPE, 'gitlab')))
    ).resolves.toBeNull();

    state.build = makeBuild({ state: 'stopping' });
    await expect(scm.resolveCredential(request(alias))).resolves.toBeNull();

    expect(referenceSpy).not.toHaveBeenCalled();
    expect(actorAccess).not.toHaveBeenCalled();
  });

  it('denies alias resolution and refuses the build when live actor access is revoked', async () => {
    const grant = await makeGrant();
    let access: EnvironmentActorAccess = 'manage';
    const actorAccess = vi.fn(async () => access);
    const { scm, refuse } = setup({ grant, reference, actorAccess });
    const alias = grant.scm!.alias!;

    await expect(scm.resolveCredential(request(alias))).resolves.toEqual({
      credential: 'kgh2.synthetic-build',
    });
    // One check before admission and one fresh revalidation inside the serialized section.
    expect(actorAccess).toHaveBeenCalledTimes(2);

    access = 'none';
    await expect(scm.resolveCredential(request(alias))).resolves.toBeNull();
    expect(refuse).toHaveBeenCalledExactlyOnceWith(BUILD_ID, 'actor_unauthorized');
  });

  it('fail-closes alias resolution without refusing on transient PostgreSQL failures', async () => {
    const grant = await makeGrant();
    const referenceSpy = vi.fn(async () => {
      throw new Error('PostgreSQL unavailable');
    });
    const actorAccess = vi.fn(async (): Promise<EnvironmentActorAccess> => 'manage');
    const { scm, refuse } = setup({
      grant,
      reference: referenceSpy,
      actorAccess,
    });

    await expect(scm.resolveCredential(request(grant.scm!.alias!))).resolves.toBeNull();
    expect(refuse).not.toHaveBeenCalled();
  });

  it('revalidates fresh authority inside the serialized section before persisting a renewal', async () => {
    const issue = vi.fn();
    const issued = await makeGrant(issue);
    let release = () => {};
    issue.mockImplementation(
      () =>
        new Promise(resolve => {
          release = () =>
            resolve({
              success: true as const,
              capability: 'kgh2.synthetic-build',
              source: 'installation' as const,
              installationId: '123',
              appType: 'standard' as const,
            });
        })
    );
    const expiredCapability = {
      ...issued.scm!.capability!,
      issuedAt: NOW - 4 * 60 * 60_000,
      expiresAt: NOW - 60 * 60_000,
    };
    const grant: BuildScmGrant = {
      ...issued,
      scm: { ...issued.scm!, capability: expiredCapability },
    };
    const setProviderState = vi.fn();
    let access: EnvironmentActorAccess = 'manage';
    const actorAccess = vi.fn(async () => access);
    const { scm, refuse } = setup({
      grant,
      reference,
      actorAccess,
      onSetProviderState: setProviderState,
      issue,
    });

    const pending = scm.resolveCredential(request(grant.scm!.alias!));
    await vi.waitFor(() => expect(issue).toHaveBeenCalledTimes(2));
    access = 'none';
    release();

    await expect(pending).resolves.toBeNull();
    expect(refuse).toHaveBeenCalledExactlyOnceWith(BUILD_ID, 'actor_unauthorized');
    expect(setProviderState).not.toHaveBeenCalled();
  });

  it('fails closed on authority denial for runner input and propagates transient errors', async () => {
    const grant = await makeGrant();
    let deleted = true;
    const { scm, refuse } = setup({
      grant,
      reference: async () => (deleted ? null : reference()),
      actorAccess: async () => 'manage',
    });
    await expect(scm.input(BUILD_ID)).rejects.toMatchObject({ name: 'BuildInactiveError' });
    expect(refuse).toHaveBeenCalledExactlyOnceWith(BUILD_ID, 'environment_deleted');

    deleted = false;
    const transient = await makeGrant();
    const { scm: failing, refuse: failingRefuse } = setup({
      grant: transient,
      reference: async () => {
        throw new Error('PostgreSQL unavailable');
      },
      actorAccess: async () => 'manage',
    });
    await expect(failing.input(BUILD_ID)).rejects.toThrow('PostgreSQL unavailable');
    expect(failingRefuse).not.toHaveBeenCalled();
  });
});
