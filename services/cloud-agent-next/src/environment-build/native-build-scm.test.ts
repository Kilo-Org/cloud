import { describe, expect, it, vi } from 'vitest';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import type { Env } from '../types.js';
import type { EnvironmentActorAccess } from './access.js';
import { createBuildAuthorityChecker } from './build-authority.js';
import {
  BuildInactiveError,
  BuilderRetryableError,
  type BuilderRefusal,
} from './builder-errors.js';
import { createNativeBuildScm, type NativeBuildScm } from './native-build-scm.js';
import type { BuildRow, BuildStore } from './store.js';

const ENVIRONMENT_ID = '11111111-1111-4111-8111-111111111111';
const SCOPE = builderCredentialScope(ENVIRONMENT_ID);
const CONTAINER_ID = 'builder-container';
const NOW = 1_800_000_000_000;
const DEADLINE = NOW + 24 * 60 * 60_000;
const BUILD_ID = '11111111-1111-4111-8111-111111111111';
const ALLOCATION_ID = '22222222-2222-4222-8222-222222222222';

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

type BuildOverrides = {
  id?: string;
  allocationId?: string;
  state?: BuildRow['state'];
  trigger?: BuildRow['trigger'];
  revision?: number;
};

function makeBuild(overrides: BuildOverrides = {}): BuildRow {
  return {
    id: overrides.id ?? 'build-1',
    revision: 1,
    trigger: 'manual',
    actor_user_id: 'user-1',
    input: INPUT_JSON,
    state: 'preparing',
    allocation_id: overrides.allocationId ?? 'allocation-1',
    created_at: NOW - 1_000,
    deadline_at: DEADLINE,
    ...overrides,
  } as unknown as BuildRow;
}

type IssueGitHubSessionCapability = (params?: { githubRepo?: string }) => Promise<unknown>;

function makeEnv(issueGitHubSessionCapability?: IssueGitHubSessionCapability) {
  const broker =
    issueGitHubSessionCapability ??
    vi.fn(async (_params?: { githubRepo?: string }): Promise<unknown> => {
      throw new Error('The credential broker must not be called');
    });
  const env = {
    SANDBOX_CONTAINERS: { idFromName: () => ({ toString: () => CONTAINER_ID }) },
    GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: broker },
  } as unknown as Env & {
    GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: typeof broker };
  };
  return { env, issueGitHubSessionCapability: broker };
}

function makeFixture(
  options: {
    build?: BuildRow;
    reference?: () => Promise<EnvironmentReference | null>;
    actorAccess?: () => Promise<EnvironmentActorAccess>;
    refuse?: (buildId: string, reason: BuilderRefusal) => Promise<void>;
    issueGitHubSessionCapability?: IssueGitHubSessionCapability;
  } = {}
) {
  const build = options.build ?? makeBuild();
  const state = {
    build,
    environment: { environmentId: ENVIRONMENT_ID, deletedAt: null as number | null },
    providerState: undefined as unknown,
  };
  const store = {
    build: vi.fn((buildId: string) => (buildId === state.build.id ? state.build : null)),
    activeBuild: vi.fn(() => state.build),
    environment: vi.fn(() => state.environment),
    providerState: vi.fn(() => state.providerState),
    setProviderState: vi.fn((_buildId: string, value: unknown) => {
      state.providerState = value;
    }),
  };
  const { env, issueGitHubSessionCapability } = makeEnv(options.issueGitHubSessionCapability);
  const authority = createBuildAuthorityChecker({
    reference:
      options.reference ?? (async () => INPUT.reference as unknown as EnvironmentReference),
    actorAccess: options.actorAccess ?? (async () => 'manage'),
  });
  const refuse = options.refuse ?? vi.fn(async () => {});
  const scm = createNativeBuildScm({
    env,
    store: store as unknown as Pick<
      BuildStore,
      'build' | 'activeBuild' | 'environment' | 'providerState' | 'setProviderState'
    >,
    transaction: write => write(),
    environmentId: ENVIRONMENT_ID,
    physicalSandboxId: 'sbx-builder',
    authority,
    refuse,
    now: () => NOW,
  });
  return { scm, store, state, refuse, issueGitHubSessionCapability, authority };
}

function githubCapability(sequence = 1) {
  return {
    success: true,
    capability: `kgh2.${sequence}`,
    installationId: 1,
    accountLogin: 'acme',
    appType: 'standard',
    source: 'installation',
    gitAuthor: { name: 'user-1', email: 'user-1@example.com' },
  } as const;
}

async function issuedAlias(scm: NativeBuildScm, buildId = 'build-1'): Promise<string> {
  const sources = await scm.input(buildId);
  const alias = sources[0]?.token;
  if (!alias) throw new Error('Missing repository alias');
  return alias;
}

describe('createNativeBuildScm live authority', () => {
  it('refuses input issuance when a manual build actor loses management access', async () => {
    const { scm, refuse, issueGitHubSessionCapability } = makeFixture({
      build: makeBuild({ trigger: 'manual' }),
      actorAccess: async () => 'read',
    });

    await expect(scm.input('build-1')).rejects.toBeInstanceOf(BuildInactiveError);
    expect(refuse).toHaveBeenCalledExactlyOnceWith('build-1', 'actor_unauthorized');
    expect(issueGitHubSessionCapability).not.toHaveBeenCalled();
  });

  it.each([
    ['deleted', async (): Promise<EnvironmentReference | null> => null, 'environment_deleted'],
    [
      'revised',
      async (): Promise<EnvironmentReference> =>
        ({
          ...INPUT.reference,
          configurationRevision: 2,
        }) as unknown as EnvironmentReference,
      'configuration_changed',
    ],
  ] as const)(
    'refuses input issuance when the environment is %s',
    async (_label, reference, reason) => {
      const { scm, refuse, issueGitHubSessionCapability } = makeFixture({ reference });

      await expect(scm.input('build-1')).rejects.toBeInstanceOf(BuildInactiveError);
      expect(refuse).toHaveBeenCalledExactlyOnceWith('build-1', reason);
      expect(issueGitHubSessionCapability).not.toHaveBeenCalled();
    }
  );

  it('fails closed with a retryable error on transient authority failure without refusing', async () => {
    const { scm, refuse, issueGitHubSessionCapability } = makeFixture({
      reference: async () => {
        throw new Error('postgres unavailable');
      },
    });

    const result = scm.input('build-1');
    await expect(result).rejects.toBeInstanceOf(BuilderRetryableError);
    await expect(result).rejects.toMatchObject({ retryable: true });
    expect(refuse).not.toHaveBeenCalled();
    expect(issueGitHubSessionCapability).not.toHaveBeenCalled();
  });

  it('refuses credential resolution when the actor is revoked', async () => {
    let access: EnvironmentActorAccess = 'manage';
    const fixture = makeFixture({
      build: makeBuild({ id: BUILD_ID, allocationId: ALLOCATION_ID }),
      actorAccess: async () => access,
      issueGitHubSessionCapability: vi.fn(async () => githubCapability()),
    });
    const credential = await issuedAlias(fixture.scm, BUILD_ID);
    access = 'none';

    await expect(
      fixture.scm.resolveCredential({
        credential,
        outboundContainerId: CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs',
        method: 'GET',
      })
    ).resolves.toBeNull();
    expect(fixture.refuse).toHaveBeenCalledExactlyOnceWith(BUILD_ID, 'actor_unauthorized');
    expect(fixture.issueGitHubSessionCapability).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['deleted', async (): Promise<EnvironmentReference | null> => null, 'environment_deleted'],
    [
      'revised',
      async (): Promise<EnvironmentReference> =>
        ({
          ...INPUT.reference,
          configurationRevision: 2,
        }) as unknown as EnvironmentReference,
      'configuration_changed',
    ],
  ] as const)(
    'refuses credential resolution when the environment is %s',
    async (_label, denyReference, reason) => {
      let reference = async (): Promise<EnvironmentReference | null> =>
        INPUT.reference as unknown as EnvironmentReference;
      const fixture = makeFixture({
        build: makeBuild({ id: BUILD_ID, allocationId: ALLOCATION_ID }),
        reference: () => reference(),
        issueGitHubSessionCapability: vi.fn(async () => githubCapability()),
      });
      const credential = await issuedAlias(fixture.scm, BUILD_ID);
      reference = denyReference;

      await expect(
        fixture.scm.resolveCredential({
          credential,
          outboundContainerId: CONTAINER_ID,
          url: 'https://github.com/acme/widgets.git/info/refs',
          method: 'GET',
        })
      ).resolves.toBeNull();
      expect(fixture.refuse).toHaveBeenCalledExactlyOnceWith(BUILD_ID, reason);
      expect(fixture.issueGitHubSessionCapability).toHaveBeenCalledTimes(1);
    }
  );

  it('returns null without refusing when credential resolution fails live authority transiently', async () => {
    let fail = false;
    const fixture = makeFixture({
      build: makeBuild({ id: BUILD_ID, allocationId: ALLOCATION_ID }),
      reference: async () => {
        if (fail) throw new Error('postgres unavailable');
        return INPUT.reference as unknown as EnvironmentReference;
      },
      issueGitHubSessionCapability: vi.fn(async () => githubCapability()),
    });
    const credential = await issuedAlias(fixture.scm, BUILD_ID);
    fail = true;

    await expect(
      fixture.scm.resolveCredential({
        credential,
        outboundContainerId: CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs',
        method: 'GET',
      })
    ).resolves.toBeNull();
    expect(fixture.refuse).not.toHaveBeenCalled();
    expect(fixture.issueGitHubSessionCapability).toHaveBeenCalledTimes(1);
  });

  it.each(['revoked', 'deleted', 'revised'] as const)(
    'denies a renewed capability when authority changes (%s) during the broker call',
    async change => {
      const buildId = BUILD_ID;
      const allocationId = ALLOCATION_ID;
      let access: EnvironmentActorAccess = 'manage';
      let deleted = false;
      let revision = 1;
      let issued = 0;
      let release: (() => void) | undefined;
      let releaseStale: (() => void) | undefined;
      let staleStarted = false;
      let checks = 0;
      const staleGate = new Promise<void>(resolve => {
        releaseStale = resolve;
      });
      const issueGitHubSessionCapability = vi.fn(async (_params?: { githubRepo?: string }) => {
        issued += 1;
        if (issued === 2) await new Promise<void>(resolve => (release = resolve));
        return githubCapability(issued);
      });
      const fixture = makeFixture({
        build: makeBuild({ id: buildId, allocationId }),
        issueGitHubSessionCapability,
        reference: async () =>
          deleted
            ? null
            : ({
                ...INPUT.reference,
                configurationRevision: revision,
              } as unknown as EnvironmentReference),
        actorAccess: async () => {
          checks += 1;
          if (checks === 4) {
            staleStarted = true;
            await staleGate;
            return 'manage';
          }
          return access;
        },
      });
      const sources = await fixture.scm.input(buildId);
      const alias = sources[0]?.token;
      if (!alias) throw new Error('Missing repository alias');
      const providerState = fixture.state.providerState as {
        scm: { scm: { capability: { issuedAt: number; expiresAt: number } } };
      };
      // Expire the cached capability so the request renews it at the broker.
      providerState.scm.scm.capability.issuedAt = NOW - 60_000;
      providerState.scm.scm.capability.expiresAt = NOW - 1_000;
      const before = JSON.stringify(fixture.state.providerState);

      const renewal = fixture.scm.resolveCredential({
        credential: alias,
        outboundContainerId: CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
        method: 'GET',
      });
      await vi.waitFor(() => expect(issued).toBe(2));
      // An older authority check of the same build is still in flight when revalidation runs.
      const stale = fixture.authority.check({
        buildId,
        allocationId,
        environmentId: ENVIRONMENT_ID,
        owner: INPUT.reference.owner as unknown as EnvironmentReference['owner'],
        actorUserId: 'user-1',
        trigger: 'manual',
        revision: 1,
        deadlineAt: DEADLINE,
        reference: INPUT.reference as unknown as EnvironmentReference,
      });
      await vi.waitFor(() => expect(staleStarted).toBe(true));
      if (change === 'revoked') access = 'none';
      else if (change === 'deleted') deleted = true;
      else revision = 2;
      release?.();

      // The serialized revalidation must query authority independently of the stale check.
      await vi.waitFor(() => expect(checks).toBe(5));
      await expect(renewal).resolves.toBeNull();
      expect(fixture.refuse).toHaveBeenCalledExactlyOnceWith(
        buildId,
        change === 'revoked'
          ? 'actor_unauthorized'
          : change === 'deleted'
            ? 'environment_deleted'
            : 'configuration_changed'
      );
      expect(JSON.stringify(fixture.state.providerState)).toBe(before);
      releaseStale?.();
      await expect(stale).resolves.toEqual({ ok: true });
    }
  );

  it('rejects invalid aliases, another scope, wrong container and inactive builds before PostgreSQL', async () => {
    const reference = vi.fn(async () => INPUT.reference as unknown as EnvironmentReference);
    const actorAccess = vi.fn(async (): Promise<EnvironmentActorAccess> => 'manage');
    const active = makeFixture({
      reference,
      actorAccess,
      build: makeBuild({ id: BUILD_ID, allocationId: ALLOCATION_ID }),
      issueGitHubSessionCapability: vi.fn(async () => githubCapability()),
    });
    const request = {
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs',
      method: 'GET',
    };

    await expect(
      active.scm.resolveCredential({ ...request, credential: 'not-a-credential' })
    ).resolves.toBeNull();
    await expect(
      active.scm.resolveCredential({
        ...request,
        credential: createControlPlaneCredential(
          builderCredentialScope('22222222-2222-4222-8222-222222222222'),
          'github'
        ),
      })
    ).resolves.toBeNull();
    expect(reference).not.toHaveBeenCalled();
    expect(actorAccess).not.toHaveBeenCalled();

    // Issue a valid alias first so only the container identity or build state differs below.
    const validAlias = await issuedAlias(active.scm, BUILD_ID);
    reference.mockClear();
    actorAccess.mockClear();

    await expect(
      active.scm.resolveCredential({
        ...request,
        credential: validAlias,
        outboundContainerId: 'another-container',
      })
    ).resolves.toBeNull();
    expect(reference).not.toHaveBeenCalled();
    expect(actorAccess).not.toHaveBeenCalled();

    active.state.build = { ...active.state.build, state: 'stopping' };
    await expect(
      active.scm.resolveCredential({
        ...request,
        credential: validAlias,
      })
    ).resolves.toBeNull();
    expect(reference).not.toHaveBeenCalled();
    expect(actorAccess).not.toHaveBeenCalled();
  });

  it('rejects unknown and retired aliases before PostgreSQL', async () => {
    const reference = vi.fn(async () => INPUT.reference as unknown as EnvironmentReference);
    const actorAccess = vi.fn(async (): Promise<EnvironmentActorAccess> => 'manage');
    const fixture = makeFixture({
      build: makeBuild({ id: BUILD_ID, allocationId: ALLOCATION_ID }),
      reference,
      actorAccess,
      issueGitHubSessionCapability: vi.fn(async () => githubCapability()),
    });
    const request = {
      outboundContainerId: CONTAINER_ID,
      url: 'https://github.com/acme/widgets.git/info/refs',
      method: 'GET',
    };

    await expect(
      fixture.scm.resolveCredential({
        ...request,
        credential: createControlPlaneCredential(SCOPE, 'github'),
      })
    ).resolves.toBeNull();
    expect(reference).not.toHaveBeenCalled();
    expect(actorAccess).not.toHaveBeenCalled();

    const alias = await issuedAlias(fixture.scm, BUILD_ID);
    reference.mockClear();
    actorAccess.mockClear();
    fixture.scm.retireScm(BUILD_ID);
    await expect(
      fixture.scm.resolveCredential({ ...request, credential: alias })
    ).resolves.toBeNull();
    expect(reference).not.toHaveBeenCalled();
    expect(actorAccess).not.toHaveBeenCalled();
  });
});
