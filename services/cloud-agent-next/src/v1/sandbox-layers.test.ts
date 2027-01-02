import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  EnvironmentForSession,
  EnvironmentOwner,
  EnvironmentReference,
  MergeProfileConfigurationArgs,
  MergeProfileConfigurationResult,
} from '@kilocode/cloud-agent-profile';
import type { NetworkSecrets } from '@kilocode/worker-utils/network-secrets';
import type { Env } from '../types.js';
import {
  ENVIRONMENT_SECRET_READ_RECORD_TIMEOUT_MS,
  recordEnvironmentSecretRead,
} from '../environment-secret-reads.js';
import type { V1ResolvedPlacement } from './admission.js';
import {
  environmentFromLoad,
  protectEnvironmentSecrets,
  resolveSandboxLayers,
  type SandboxEnvironment,
  type SandboxLayerDeps,
} from './sandbox-layers.js';
import { V1Failure } from './errors.js';

const OWNER = { type: 'user' as const, id: 'user-1' };

/** The layers leave the Worker for the Sandbox DO, so they must carry none of these tokens. */
function expectNoGitToken(layers: object, ...tokens: string[]) {
  const serialized = JSON.stringify(layers);
  for (const token of tokens) expect(serialized).not.toContain(token);
}
const ENVIRONMENT_ID = '11111111-1111-4111-8111-111111111111';
const PROFILE_ID = '22222222-2222-4222-8222-222222222222';
const WORKTREE_ID = 'worktree_33333333-3333-4333-8333-333333333333';
const WORKTREE_DIRECTORY = `/workspace/user-1/worktrees/${WORKTREE_ID}`;

const managedPlacement: V1ResolvedPlacement = {
  provider: 'kilo-managed',
  allocation: 'cloudflare-containers-standard-3',
  binding: { kind: 'cloudflare-containers' },
};

const awsPlacement: V1ResolvedPlacement = {
  provider: 'aws-ec2',
  allocation: 'aws-ec2-8g',
  binding: {
    kind: 'aws-ec2',
    source: { kind: 'byoc', userId: 'user-1', credentialId: 'credential-1' },
  } as V1ResolvedPlacement['binding'],
};

function environmentReference(
  repositories: Array<{ repoFullName: string; leaf: string }>
): EnvironmentReference {
  return {
    environmentId: ENVIRONMENT_ID,
    owner: OWNER,
    configurationRevision: 3,
    repositories: repositories.map(repository => ({
      identity: { platform: 'github', repoFullName: repository.repoFullName },
      repoFullName: repository.repoFullName,
      leaf: repository.leaf,
    })),
  };
}

function oneRepositoryEnvironment(
  overrides: Partial<EnvironmentForSession> = {}
): SandboxEnvironment {
  return {
    environment: {
      layer: {
        envVars: { API_URL: 'https://api.example.com' },
        encryptedSecrets: {
          SERVICE_TOKEN: {
            encryptedData: 'data',
            encryptedDEK: 'dek',
            algorithm: 'rsa-aes-256-gcm',
            version: 1,
          },
        },
        setupCommands: ['pnpm install'],
        startCommands: ['pnpm start'],
      },
      reference: {
        environmentId: ENVIRONMENT_ID,
        owner: OWNER,
        configurationRevision: 3,
        repository: { platform: 'github', repoFullName: 'acme/widgets' },
      },
      sandboxAllocation: 'cloudflare-containers-standard-4',
      egressMode: 'allowlist',
      egressAllowlist: ['registry.example.com'],
      egressRequiredHosts: ['api.example.com'],
      ...overrides,
    },
    repositories: [
      {
        identity: { platform: 'github', repoFullName: 'acme/widgets' },
        repoFullName: 'acme/widgets',
        cloneUrl: null,
      },
    ],
  };
}

function multiRepositoryEnvironment(networkSecrets?: NetworkSecrets): SandboxEnvironment {
  const reference = environmentReference([
    { repoFullName: 'acme/web', leaf: 'web' },
    { repoFullName: 'acme/api', leaf: 'api' },
  ]);
  const members = reference.repositories ?? [];
  return {
    environment: {
      layer: {
        envVars: { STAGE: 'test' },
        setupCommands: [],
        ...(networkSecrets === undefined ? {} : { networkSecrets }),
        repositories: members,
      },
      reference,
      sandboxAllocation: null,
      egressMode: null,
      egressAllowlist: null,
      egressRequiredHosts: [],
    },
    repositories: members.map(member => ({
      identity: member.identity,
      repoFullName: member.repoFullName,
      cloneUrl: null,
    })),
  };
}

const mergedProfile: MergeProfileConfigurationResult = {
  resolvedProfileId: PROFILE_ID,
  envVars: { API_URL: 'https://api.example.com', PROFILE_VAR: 'profile' },
  encryptedSecrets: {
    SERVICE_TOKEN: {
      encryptedData: 'data',
      encryptedDEK: 'dek',
      algorithm: 'rsa-aes-256-gcm',
      version: 1,
    },
  },
  setupCommands: ['pnpm install', 'pnpm profile-setup'],
  startCommands: ['pnpm start'],
  environmentSetupCommandCount: 1,
  mcpServers: [
    {
      name: 'docs',
      type: 'remote',
      enabled: true,
      url: 'https://mcp.example.com',
      headers: {},
    },
  ],
  skills: [{ name: 'review', source: 'acme/review' }],
  agents: [],
};

function deps(overrides: Partial<SandboxLayerDeps> = {}): SandboxLayerDeps {
  return {
    principal: { userId: 'user-1', orgId: null },
    loadEnvironment: async () => oneRepositoryEnvironment(),
    resolvePlacement: async input =>
      input.size === 'large'
        ? {
            provider: 'kilo-managed' as const,
            allocation: 'cloudflare-containers-standard-4' as const,
            binding: { kind: 'cloudflare-containers' as const },
          }
        : managedPlacement,
    mergeProfile: async (args: MergeProfileConfigurationArgs) => ({
      ...mergedProfile,
      ...(args.environment?.networkSecrets === undefined
        ? {}
        : { networkSecrets: args.environment.networkSecrets }),
    }),
    resolveGitCredential: async () => ({ token: 'git-token' }),
    resolveDefaultBranch: async () => 'trunk',
    decryptSecrets: async () => ({ SERVICE_TOKEN: 'decrypted' }),
    ...overrides,
  };
}

describe('one environment-backed sandbox', () => {
  it('resolves the repository, the snapshot layout, the variables and the egress policy', async () => {
    const mergeProfile = vi.fn(async (_args: MergeProfileConfigurationArgs) => mergedProfile);
    const layers = await resolveSandboxLayers(deps({ mergeProfile }), {
      worktreeId: WORKTREE_ID,
      environmentId: ENVIRONMENT_ID,
    });

    expect(layers).toMatchObject({
      mode: 'environment',
      directory: '/workspace/app',
      provider: 'kilo-managed',
      allocation: 'cloudflare-containers-standard-4',
      environmentSetupCommandCount: 1,
      profileId: PROFILE_ID,
      repositories: [{ fullName: 'acme/widgets', branch: 'trunk' }],
      git: { url: 'https://github.com/acme/widgets', platform: 'github' },
      roots: null,
      env: {
        API_URL: 'https://api.example.com',
        PROFILE_VAR: 'profile',
        SERVICE_TOKEN: 'decrypted',
      },
      setupCommands: ['pnpm install', 'pnpm profile-setup'],
      startCommands: ['pnpm start'],
      egressMode: 'allowlist',
      egressAllowlist: ['registry.example.com', 'api.example.com'],
    });
    expectNoGitToken(layers, 'git-token');
    expect(layers.environment).toMatchObject({
      environmentId: ENVIRONMENT_ID,
      configurationRevision: 3,
      repository: { platform: 'github', repoFullName: 'acme/widgets' },
    });
    expect(mergeProfile).toHaveBeenCalledWith({
      owner: OWNER,
      environment: expect.objectContaining({
        envVars: { API_URL: 'https://api.example.com' },
      }),
    });
  });

  it('keeps every repository of a multi-repository environment under /workspace', async () => {
    const resolveGitCredential = vi.fn(async (repository: { fullName: string }) => ({
      token: `token-for-${repository.fullName}`,
    }));
    const layers = await resolveSandboxLayers(
      deps({
        loadEnvironment: async () => multiRepositoryEnvironment(),
        resolvePlacement: async () => ({
          provider: 'kilo-managed',
          allocation: 'cloudflare-containers-standard-3',
          binding: { kind: 'cloudflare-containers' },
        }),
        resolveGitCredential,
      }),
      {
        worktreeId: WORKTREE_ID,
        environmentId: ENVIRONMENT_ID,
      }
    );

    expect(layers).toMatchObject({
      mode: 'environment',
      directory: '/workspace',
      git: { url: 'https://github.com/acme/web', platform: 'github' },
      environmentSetupCommandCount: 0,
    });
    expect(layers.roots).toEqual([
      {
        directory: '/workspace/web',
        repoFullName: 'acme/web',
        git: { url: 'https://github.com/acme/web', platform: 'github' },
        branch: 'trunk',
      },
      {
        directory: '/workspace/api',
        repoFullName: 'acme/api',
        git: { url: 'https://github.com/acme/api', platform: 'github' },
        branch: 'trunk',
      },
    ]);
    expect(layers.repositories).toEqual([
      { fullName: 'acme/web', branch: 'trunk' },
      { fullName: 'acme/api', branch: 'trunk' },
    ]);
    // Each member is authorized for this owner, but no token leaves the Worker: the Sandbox DO
    // issues its own placeholder for every repository.
    expect(resolveGitCredential.mock.calls.map(([repository]) => repository.fullName)).toEqual([
      'acme/web',
      'acme/api',
    ]);
    expectNoGitToken(layers, 'token-for-acme/web', 'token-for-acme/api');
    expect(layers.environment?.repositories?.map(member => member.branch)).toEqual([
      'trunk',
      'trunk',
    ]);
  });

  it('authorizes each host a multi-repository environment adds without keeping its token', async () => {
    const gitlabCloneUrl = 'https://gitlab.example.com/group/api';
    const reference: EnvironmentReference = {
      environmentId: ENVIRONMENT_ID,
      owner: OWNER,
      configurationRevision: 3,
      repositories: [
        {
          identity: { platform: 'github', repoFullName: 'acme/web' },
          repoFullName: 'acme/web',
          leaf: 'web',
        },
        {
          identity: { platform: 'gitlab', cloneUrl: gitlabCloneUrl },
          repoFullName: 'group/api',
          leaf: 'api',
        },
      ],
    };
    const members = reference.repositories ?? [];
    const environment: SandboxEnvironment = {
      environment: {
        layer: { envVars: {}, setupCommands: [], repositories: members },
        reference,
        sandboxAllocation: null,
        egressMode: null,
        egressAllowlist: null,
        egressRequiredHosts: [],
      },
      repositories: [
        {
          identity: { platform: 'github', repoFullName: 'acme/web' },
          repoFullName: 'acme/web',
          cloneUrl: null,
        },
        {
          identity: { platform: 'gitlab', cloneUrl: gitlabCloneUrl },
          repoFullName: 'group/api',
          cloneUrl: gitlabCloneUrl,
        },
      ],
    };
    const resolveGitCredential = vi.fn(async (repository: { platform: string }) => ({
      token: repository.platform === 'gitlab' ? 'gitlab-token' : 'github-token',
    }));
    const layers = await resolveSandboxLayers(
      deps({ loadEnvironment: async () => environment, resolveGitCredential }),
      { worktreeId: WORKTREE_ID, environmentId: ENVIRONMENT_ID }
    );

    expect(layers.git).toEqual({ url: 'https://github.com/acme/web', platform: 'github' });
    expect(resolveGitCredential).toHaveBeenCalledTimes(2);
    expectNoGitToken(layers, 'github-token', 'gitlab-token');
    expect(layers.roots?.map(root => root.git)).toEqual([
      { url: 'https://github.com/acme/web', platform: 'github' },
      { url: gitlabCloneUrl, platform: 'gitlab' },
    ]);
  });

  it('keeps a single private V2 repository as one root without its token', async () => {
    const reference = environmentReference([{ repoFullName: 'acme/widgets', leaf: 'widgets' }]);
    const members = reference.repositories ?? [];
    const layers = await resolveSandboxLayers(
      deps({
        loadEnvironment: async () => ({
          environment: {
            layer: { envVars: {}, setupCommands: [], repositories: members },
            reference,
            sandboxAllocation: null,
            egressMode: null,
            egressAllowlist: null,
            egressRequiredHosts: [],
          },
          repositories: members.map(member => ({
            identity: member.identity,
            repoFullName: member.repoFullName,
            cloneUrl: null,
          })),
        }),
      }),
      { worktreeId: WORKTREE_ID, environmentId: ENVIRONMENT_ID }
    );

    expect(layers.roots).toHaveLength(1);
    expectNoGitToken(layers, 'git-token');
  });

  it('adds the pinned repository hosts to an allowlisted environment', async () => {
    const gitlabCloneUrl = 'https://gitlab.example.com/group/api';
    const reference: EnvironmentReference = {
      environmentId: ENVIRONMENT_ID,
      owner: OWNER,
      configurationRevision: 3,
      repositories: [
        {
          identity: { platform: 'github', repoFullName: 'acme/web' },
          repoFullName: 'acme/web',
          leaf: 'web',
        },
        {
          identity: { platform: 'gitlab', cloneUrl: gitlabCloneUrl },
          repoFullName: 'group/api',
          leaf: 'api',
        },
      ],
    };
    const members = reference.repositories ?? [];
    const layers = await resolveSandboxLayers(
      deps({
        loadEnvironment: async () => ({
          environment: {
            layer: { envVars: {}, setupCommands: [], repositories: members },
            reference,
            sandboxAllocation: null,
            egressMode: 'allowlist',
            egressAllowlist: ['registry.example.com'],
            egressRequiredHosts: ['api.example.com'],
          },
          repositories: [
            {
              identity: { platform: 'github', repoFullName: 'acme/web' },
              repoFullName: 'acme/web',
              cloneUrl: null,
            },
            {
              identity: { platform: 'gitlab', cloneUrl: gitlabCloneUrl },
              repoFullName: 'group/api',
              cloneUrl: gitlabCloneUrl,
            },
          ],
        }),
      }),
      { worktreeId: WORKTREE_ID, environmentId: ENVIRONMENT_ID }
    );

    expect(layers.egressMode).toBe('allowlist');
    expect(layers.egressAllowlist).toEqual([
      'registry.example.com',
      'api.example.com',
      'gitlab.example.com',
    ]);
  });

  it('refuses a secondary repository host an allowlist cannot name', async () => {
    const gitlabCloneUrl = 'https://192.0.2.10/group/api';
    const reference: EnvironmentReference = {
      environmentId: ENVIRONMENT_ID,
      owner: OWNER,
      configurationRevision: 3,
      repositories: [
        {
          identity: { platform: 'github', repoFullName: 'acme/web' },
          repoFullName: 'acme/web',
          leaf: 'web',
        },
        {
          identity: { platform: 'gitlab', cloneUrl: gitlabCloneUrl },
          repoFullName: 'group/api',
          leaf: 'api',
        },
      ],
    };
    const members = reference.repositories ?? [];
    const failure = await resolveSandboxLayers(
      deps({
        loadEnvironment: async () => ({
          environment: {
            layer: { envVars: {}, setupCommands: [], repositories: members },
            reference,
            sandboxAllocation: null,
            egressMode: 'allowlist',
            egressAllowlist: [],
            egressRequiredHosts: [],
          },
          repositories: [
            {
              identity: { platform: 'github', repoFullName: 'acme/web' },
              repoFullName: 'acme/web',
              cloneUrl: null,
            },
            {
              identity: { platform: 'gitlab', cloneUrl: gitlabCloneUrl },
              repoFullName: 'group/api',
              cloneUrl: gitlabCloneUrl,
            },
          ],
        }),
      }),
      { worktreeId: WORKTREE_ID, environmentId: ENVIRONMENT_ID }
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject({ status: 400, code: 'invalid_repository' });
  });

  it('applies a branch override only to a repository the environment contains', async () => {
    const resolveDefaultBranch = vi.fn(async () => 'trunk');
    const layers = await resolveSandboxLayers(deps({ resolveDefaultBranch }), {
      worktreeId: WORKTREE_ID,
      environmentId: ENVIRONMENT_ID,
      repositories: [{ platform: 'github', fullName: 'acme/widgets', branch: 'release' }],
    });
    expect(layers.repositories).toEqual([{ fullName: 'acme/widgets', branch: 'release' }]);
    expect(layers.environment?.repository).toEqual({
      platform: 'github',
      repoFullName: 'acme/widgets',
    });
    expect(resolveDefaultBranch).not.toHaveBeenCalled();
  });

  it('refuses a repository the environment does not contain', async () => {
    const failure = await resolveSandboxLayers(deps(), {
      worktreeId: WORKTREE_ID,
      environmentId: ENVIRONMENT_ID,
      repositories: [{ platform: 'github', fullName: 'acme/other' }],
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(V1Failure);
    expect(failure).toMatchObject({
      status: 400,
      code: 'repositories_not_in_environment',
    });
  });

  it('refuses an override with another platform or a duplicate repository', async () => {
    const wrongPlatform = await resolveSandboxLayers(deps(), {
      worktreeId: WORKTREE_ID,
      environmentId: ENVIRONMENT_ID,
      repositories: [{ platform: 'gitlab', fullName: 'acme/widgets' }],
    }).catch((error: unknown) => error);
    expect(wrongPlatform).toMatchObject({ status: 400, code: 'invalid_repository' });

    const duplicate = await resolveSandboxLayers(deps(), {
      worktreeId: WORKTREE_ID,
      environmentId: ENVIRONMENT_ID,
      repositories: [
        { platform: 'github', fullName: 'acme/widgets', branch: 'one' },
        { platform: 'github', fullName: 'ACME/widgets', branch: 'two' },
      ],
    }).catch((error: unknown) => error);
    expect(duplicate).toMatchObject({ status: 400, code: 'invalid_repository' });
  });

  it('refuses a Bitbucket environment repository', async () => {
    const bitbucket: SandboxEnvironment = {
      environment: {
        ...oneRepositoryEnvironment().environment,
        reference: {
          environmentId: ENVIRONMENT_ID,
          owner: OWNER,
          configurationRevision: 1,
          repository: { platform: 'bitbucket', workspaceUuid: 'a', repositoryUuid: 'b' },
        },
      },
      repositories: [
        {
          identity: { platform: 'bitbucket', workspaceUuid: 'a', repositoryUuid: 'b' },
          repoFullName: 'acme/widgets',
          cloneUrl: null,
        },
      ],
    };
    const failure = await resolveSandboxLayers(deps({ loadEnvironment: async () => bitbucket }), {
      worktreeId: WORKTREE_ID,
      environmentId: ENVIRONMENT_ID,
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: 400, code: 'unsupported_repository_platform' });
  });

  it('refuses a saved allocation this API cannot request', async () => {
    const environment = oneRepositoryEnvironment({
      sandboxAllocation: 'aws-ec2-8g-4vcpu',
    });
    const failure = await resolveSandboxLayers(deps({ loadEnvironment: async () => environment }), {
      worktreeId: WORKTREE_ID,
      environmentId: ENVIRONMENT_ID,
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      status: 400,
      code: 'unsupported_environment_allocation',
    });

    // An explicit provider and size are the caller's placement: the unusable
    // saved allocation cannot override them.
    const resolvePlacement = vi.fn(async () => awsPlacement);
    const layers = await resolveSandboxLayers(
      deps({ loadEnvironment: async () => environment, resolvePlacement }),
      {
        worktreeId: WORKTREE_ID,
        environmentId: ENVIRONMENT_ID,
        provider: 'aws-ec2',
        size: 'small',
      }
    );
    expect(resolvePlacement).toHaveBeenCalledWith({ provider: 'aws-ec2', size: 'small' });
    expect(layers.provider).toBe('aws-ec2');
  });

  it.each(['vercel-small', 'vercel-large'] as const)(
    'skips a saved retired %s allocation and uses the default placement',
    async sandboxAllocation => {
      const environment = oneRepositoryEnvironment({ sandboxAllocation });
      const resolvePlacement = vi.fn(async () => awsPlacement);
      const layers = await resolveSandboxLayers(
        deps({ loadEnvironment: async () => environment, resolvePlacement }),
        { worktreeId: WORKTREE_ID, environmentId: ENVIRONMENT_ID }
      );
      expect(resolvePlacement).toHaveBeenCalledWith({});
      expect(layers.provider).toBe('aws-ec2');
    }
  );

  it('lets a registered provider take the environment size without becoming a caller placement', async () => {
    const environment = oneRepositoryEnvironment({ sandboxAllocation: 'aws-ec2-8g' });
    const resolvePlacement = vi.fn(async () => awsPlacement);
    const layers = await resolveSandboxLayers(
      deps({ loadEnvironment: async () => environment, resolvePlacement }),
      {
        worktreeId: WORKTREE_ID,
        environmentId: ENVIRONMENT_ID,
        requiredProvider: 'aws-ec2',
      }
    );
    // The registered provider is a constraint, not a caller placement: the
    // environment's saved size still applies.
    expect(resolvePlacement).toHaveBeenCalledWith({ provider: 'aws-ec2', size: 'medium' });
    expect(layers.provider).toBe('aws-ec2');
  });

  it('ignores a saved size when its provider differs from the registered one', async () => {
    const environment = oneRepositoryEnvironment({ sandboxAllocation: 'aws-ec2-8g' });
    const resolvePlacement = vi.fn(async () => ({
      provider: 'kilo-managed' as const,
      allocation: 'cloudflare-containers-standard-3' as const,
      binding: { kind: 'cloudflare-containers' } as V1ResolvedPlacement['binding'],
    }));
    const layers = await resolveSandboxLayers(
      deps({ loadEnvironment: async () => environment, resolvePlacement }),
      {
        worktreeId: WORKTREE_ID,
        environmentId: ENVIRONMENT_ID,
        requiredProvider: 'kilo-managed',
      }
    );
    expect(resolvePlacement).toHaveBeenCalledWith({ provider: 'kilo-managed' });
    expect(layers.provider).toBe('kilo-managed');
  });

  it('uses a pinned placement even when the saved allocation is unmapped', async () => {
    const environment = oneRepositoryEnvironment({
      sandboxAllocation: 'aws-ec2-8g-4vcpu',
    });
    const layers = await resolveSandboxLayers(deps({ loadEnvironment: async () => environment }), {
      worktreeId: WORKTREE_ID,
      environmentId: ENVIRONMENT_ID,
      placement: managedPlacement,
    });
    expect(layers).toMatchObject({
      provider: 'kilo-managed',
      allocation: 'cloudflare-containers-standard-3',
      binding: { kind: 'cloudflare-containers' },
    });
  });

  it('refuses AWS network secrets on a provider that cannot use them', async () => {
    const networkSecrets: NetworkSecrets = {
      NPM_TOKEN: {
        allowedHosts: ['registry.npmjs.org'],
        locations: ['header'],
        aws: {
          installation: '33333333-3333-4333-8333-333333333333',
          parameter:
            '/kilo/33333333-3333-4333-8333-333333333333/secrets/44444444-4444-4444-8444-444444444444',
          version: 1,
        },
      },
    };
    const failure = await resolveSandboxLayers(
      deps({ loadEnvironment: async () => multiRepositoryEnvironment(networkSecrets) }),
      {
        worktreeId: WORKTREE_ID,
        environmentId: ENVIRONMENT_ID,
      }
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: 400, code: 'invalid_network_secrets' });

    const layers = await resolveSandboxLayers(
      deps({
        loadEnvironment: async () => multiRepositoryEnvironment(networkSecrets),
        resolvePlacement: async () => awsPlacement,
      }),
      {
        worktreeId: WORKTREE_ID,
        environmentId: ENVIRONMENT_ID,
      }
    );
    expect(layers.provider).toBe('aws-ec2');
  });

  it('refuses a network secret the profile adds that the provider cannot store', async () => {
    const awsRef: NetworkSecrets = {
      PROFILE_TOKEN: {
        allowedHosts: ['api.example.com'],
        locations: ['header'],
        aws: {
          installation: '44444444-4444-4444-8444-444444444444',
          parameter:
            '/kilo/44444444-4444-4444-8444-444444444444/secrets/55555555-5555-4555-8555-555555555555',
          version: 1,
        },
      },
    };
    const failure = await resolveSandboxLayers(
      deps({
        mergeProfile: async () => ({ ...mergedProfile, networkSecrets: awsRef }),
      }),
      {
        worktreeId: WORKTREE_ID,
        environmentId: ENVIRONMENT_ID,
        profileId: PROFILE_ID,
      }
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: 400, code: 'invalid_network_secrets' });
  });

  it("uses the profile's override of an environment network secret", async () => {
    const storedEnvironment: NetworkSecrets = {
      NPM_TOKEN: {
        allowedHosts: ['registry.npmjs.org'],
        locations: ['header'],
        envelope: {
          encryptedData: 'data',
          encryptedDEK: 'dek',
          algorithm: 'rsa-aes-256-gcm',
          version: 1,
        },
      },
    };
    const overridden: NetworkSecrets = {
      NPM_TOKEN: {
        allowedHosts: ['registry.npmjs.org'],
        locations: ['header'],
        aws: {
          installation: '55555555-5555-4555-8555-555555555555',
          parameter:
            '/kilo/55555555-5555-4555-8555-555555555555/secrets/66666666-6666-4666-8666-666666666666',
          version: 1,
        },
      },
    };
    const environment = multiRepositoryEnvironment(storedEnvironment);
    const layers = await resolveSandboxLayers(
      deps({
        loadEnvironment: async () => environment,
        mergeProfile: async () => ({ ...mergedProfile, networkSecrets: overridden }),
        resolvePlacement: async () => awsPlacement,
      }),
      {
        worktreeId: WORKTREE_ID,
        environmentId: ENVIRONMENT_ID,
      }
    );
    expect(layers.provider).toBe('aws-ec2');
    expect(layers.networkSecrets).toEqual(overridden);
  });

  it('refuses an allowlist and required hosts above the shared cap', async () => {
    const allowlist = Array.from({ length: 100 }, (_, index) => `host-${index}.example.com`);
    const environment = oneRepositoryEnvironment({
      egressAllowlist: allowlist,
      egressRequiredHosts: ['required.example.com'],
    });
    const failure = await resolveSandboxLayers(deps({ loadEnvironment: async () => environment }), {
      worktreeId: WORKTREE_ID,
      environmentId: ENVIRONMENT_ID,
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: 400, code: 'egress_allowlist_too_large' });
  });

  it('refuses an environment that does not belong to the caller', async () => {
    const failure = await resolveSandboxLayers(deps({ loadEnvironment: async () => null }), {
      worktreeId: WORKTREE_ID,
      environmentId: ENVIRONMENT_ID,
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: 403, code: 'environment_access_denied' });
  });

  it('lets the caller’s provider and size win over the saved allocation', async () => {
    const resolvePlacement = vi.fn(async () => awsPlacement);
    await resolveSandboxLayers(deps({ resolvePlacement }), {
      worktreeId: WORKTREE_ID,
      environmentId: ENVIRONMENT_ID,
      provider: 'aws-ec2',
      size: 'medium',
    });
    expect(resolvePlacement).toHaveBeenCalledWith({ provider: 'aws-ec2', size: 'medium' });
  });
});

describe('a profile-backed sandbox', () => {
  it('resolves a blank sandbox with the profile variables and no repository', async () => {
    const layers = await resolveSandboxLayers(deps(), {
      worktreeId: WORKTREE_ID,
      profileId: PROFILE_ID,
    });
    expect(layers).toMatchObject({
      mode: 'blank',
      directory: WORKTREE_DIRECTORY,
      profileId: PROFILE_ID,
      repositories: [],
      git: null,
      roots: null,
      environment: null,
      env: {
        API_URL: 'https://api.example.com',
        PROFILE_VAR: 'profile',
        SERVICE_TOKEN: 'decrypted',
      },
      setupCommands: ['pnpm install', 'pnpm profile-setup'],
      startCommands: ['pnpm start'],
    });
  });

  it('resolves one repository beside the profile', async () => {
    const layers = await resolveSandboxLayers(deps(), {
      worktreeId: WORKTREE_ID,
      profileId: PROFILE_ID,
      repositories: [{ platform: 'gitlab', fullName: 'acme/widgets' }],
    });
    expect(layers).toMatchObject({
      mode: 'repository',
      directory: WORKTREE_DIRECTORY,
      profileId: PROFILE_ID,
      repositories: [{ fullName: 'acme/widgets', branch: 'trunk' }],
      git: { url: 'https://gitlab.com/acme/widgets', platform: 'gitlab' },
      roots: null,
    });
  });

  it('refuses more than one repository without an environment', async () => {
    const failure = await resolveSandboxLayers(deps(), {
      worktreeId: WORKTREE_ID,
      repositories: [
        { platform: 'github', fullName: 'acme/one' },
        { platform: 'github', fullName: 'acme/two' },
      ],
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: 400, code: 'unsupported_repositories' });
  });
});

describe('the by-id environment load', () => {
  it('answers a missing environment and a draft with their refusals', () => {
    expect(environmentFromLoad({ status: 'not-found' })).toBeNull();
    expect(() => environmentFromLoad({ status: 'draft' })).toThrowError(
      expect.objectContaining({ status: 400, code: 'environment_not_ready' })
    );
  });

  it('records the AWS secret-read marker and reads the environment back', async () => {
    const recordSecretRead = vi.fn(async () => undefined);
    const environment = multiRepositoryEnvironment({
      NPM_TOKEN: {
        allowedHosts: ['registry.npmjs.org'],
        locations: ['header'],
        aws: {
          installation: '33333333-3333-4333-8333-333333333333',
          parameter:
            '/kilo/33333333-3333-4333-8333-333333333333/secrets/44444444-4444-4444-8444-444444444444',
          version: 1,
        },
      },
    });
    await protectEnvironmentSecrets(
      {
        env: { ENVIRONMENT_BUILD: { getByName: () => ({ recordSecretRead }) } } as never,
        reload: async () => environment,
      },
      OWNER,
      environment
    );
    expect(recordSecretRead).toHaveBeenCalledWith({ ownerType: 'user', ownerId: 'user-1' });

    // The refreshed read is the one the caller uses, so a non-AWS edit between
    // the two loads is not pinned stale.
    const refreshed: SandboxEnvironment = {
      ...environment,
      environment: {
        ...environment.environment,
        sandboxAllocation: 'cloudflare-containers-standard-4',
      },
    };
    const used = await protectEnvironmentSecrets(
      {
        env: { ENVIRONMENT_BUILD: { getByName: () => ({ recordSecretRead }) } } as never,
        reload: async () => refreshed,
      },
      OWNER,
      environment
    );
    expect(used).toBe(refreshed);

    const failure = await protectEnvironmentSecrets(
      {
        env: { ENVIRONMENT_BUILD: { getByName: () => ({ recordSecretRead }) } } as never,
        reload: async () => null,
      },
      OWNER,
      environment
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: 409, code: 'environment_changed' });
  });

  it('does not record a marker when the environment has no AWS secret', async () => {
    const recordSecretRead = vi.fn(async () => undefined);
    await protectEnvironmentSecrets(
      {
        env: { ENVIRONMENT_BUILD: { getByName: () => ({ recordSecretRead }) } } as never,
        reload: async () => oneRepositoryEnvironment(),
      },
      OWNER,
      oneRepositoryEnvironment()
    );
    expect(recordSecretRead).not.toHaveBeenCalled();
  });
});

describe('the profile merge of a sandbox resolution', () => {
  it('passes the pinned profile and the environment layer in the documented order', async () => {
    const mergeProfile = vi.fn(async (_args: MergeProfileConfigurationArgs) => mergedProfile);
    await resolveSandboxLayers(deps({ mergeProfile }), {
      worktreeId: WORKTREE_ID,
      environmentId: ENVIRONMENT_ID,
      profileId: PROFILE_ID,
    });
    expect(mergeProfile).toHaveBeenCalledTimes(1);
    expect(mergeProfile.mock.calls[0]?.[0]).toMatchObject({
      profileId: PROFILE_ID,
      owner: OWNER,
      environment: expect.objectContaining({
        setupCommands: ['pnpm install'],
        envVars: { API_URL: 'https://api.example.com' },
      }),
    });
  });

  it('answers an unreadable profile as a definitive refusal', async () => {
    const { ProfileNotFoundError } = await import('@kilocode/cloud-agent-profile');
    const failure = await resolveSandboxLayers(
      deps({
        mergeProfile: async () => {
          throw new ProfileNotFoundError(PROFILE_ID);
        },
      }),
      {
        worktreeId: WORKTREE_ID,
        profileId: PROFILE_ID,
      }
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: 403, code: 'profile_access_denied' });
  });
});

// Deterministic fixtures: user ids are case-sensitive, organization and environment ids are
// canonical lowercase UUIDs.
const SEED_TIME_MS = 1_700_000_000_000;
const MARKER_USER: EnvironmentOwner = { type: 'user', id: 'Owner-Case-Sensitive' };
const MARKER_ORG: EnvironmentOwner = {
  type: 'organization',
  id: '00000000-0000-4000-8000-000000000001',
};
const MARKER_ENVIRONMENT_ID = '00000000-0000-4000-8000-000000000002';
const UPPER_MARKER_ENVIRONMENT_ID = MARKER_ENVIRONMENT_ID.toUpperCase();

type RecordSecretRead = (input: { ownerType: string; ownerId: string }) => Promise<void>;

function makeMarkerEnv(recordSecretRead: RecordSecretRead) {
  const recordSecretReadMock = vi.fn(recordSecretRead);
  const getByName = vi.fn(() => ({ recordSecretRead: recordSecretReadMock }));
  const env = {
    ENVIRONMENT_BUILD: { getByName },
  } as unknown as Pick<Env, 'ENVIRONMENT_BUILD'>;
  return { env, getByName, recordSecretReadMock };
}

/** Observe a promise without leaving a rejected branch unhandled or hanging the test. */
function settle<T>(promise: Promise<T>) {
  return promise.then(
    value => ({ status: 'fulfilled' as const, value }),
    error => ({ status: 'rejected' as const, error })
  );
}

describe('recordEnvironmentSecretRead', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('times out a never-settling marker write at the default 5s deadline with one attempt', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SEED_TIME_MS);
    const pendingWrite = new Promise<void>(() => {});
    const { env, getByName, recordSecretReadMock } = makeMarkerEnv(() => pendingWrite);

    const pending = settle(recordEnvironmentSecretRead(env, MARKER_USER, MARKER_ENVIRONMENT_ID));

    await vi.advanceTimersByTimeAsync(ENVIRONMENT_SECRET_READ_RECORD_TIMEOUT_MS - 1);
    await expect(Promise.race([pending, Promise.resolve('still-pending' as const)])).resolves.toBe(
      'still-pending'
    );

    await vi.advanceTimersByTimeAsync(1);
    const outcome = await Promise.race([pending, Promise.resolve('still-pending' as const)]);

    expect(outcome).not.toBe('still-pending');
    if (outcome === 'still-pending') throw new Error('unreachable');
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') throw new Error('unreachable');
    expect(outcome.error).toBeInstanceOf(DOMException);
    expect((outcome.error as DOMException).name).toBe('TimeoutError');
    expect(getByName).toHaveBeenCalledTimes(1);
    expect(recordSecretReadMock).toHaveBeenCalledTimes(1);
  });

  it('bounds an explicit deadlineAt and never retries the write', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SEED_TIME_MS);
    const pendingWrite = new Promise<void>(() => {});
    const { env, recordSecretReadMock } = makeMarkerEnv(() => pendingWrite);
    const deadlineAt = SEED_TIME_MS + 750;

    const pending = settle(
      recordEnvironmentSecretRead(env, MARKER_USER, MARKER_ENVIRONMENT_ID, deadlineAt)
    );

    await vi.advanceTimersByTimeAsync(749);
    const beforeDeadline = await Promise.race([pending, Promise.resolve('still-pending' as const)]);
    expect(beforeDeadline).toBe('still-pending');

    await vi.advanceTimersByTimeAsync(1);
    const outcome = await Promise.race([pending, Promise.resolve('still-pending' as const)]);

    expect(outcome).not.toBe('still-pending');
    if (outcome === 'still-pending' || outcome.status !== 'rejected') {
      throw new Error('expected a TimeoutError rejection');
    }
    expect((outcome.error as DOMException).name).toBe('TimeoutError');
    expect(recordSecretReadMock).toHaveBeenCalledTimes(1);
  });

  it('rejects an already-expired deadline without invoking the stub', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SEED_TIME_MS);
    const { env, getByName, recordSecretReadMock } = makeMarkerEnv(async () => {});

    const outcome = await settle(
      recordEnvironmentSecretRead(env, MARKER_USER, MARKER_ENVIRONMENT_ID, SEED_TIME_MS - 1)
    );

    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') throw new Error('unreachable');
    expect((outcome.error as DOMException).name).toBe('TimeoutError');
    expect(getByName).not.toHaveBeenCalled();
    expect(recordSecretReadMock).not.toHaveBeenCalled();
  });

  it('normalizes organization and environment ids while preserving user-id casing', async () => {
    const { env, getByName, recordSecretReadMock } = makeMarkerEnv(async () => {});

    await recordEnvironmentSecretRead(env, MARKER_ORG, UPPER_MARKER_ENVIRONMENT_ID);
    expect(getByName).toHaveBeenNthCalledWith(1, MARKER_ENVIRONMENT_ID.toLowerCase());
    expect(recordSecretReadMock).toHaveBeenNthCalledWith(1, {
      ownerType: 'organization',
      ownerId: MARKER_ORG.id.toLowerCase(),
    });

    await recordEnvironmentSecretRead(env, MARKER_USER, UPPER_MARKER_ENVIRONMENT_ID);
    expect(getByName).toHaveBeenNthCalledWith(2, MARKER_ENVIRONMENT_ID.toLowerCase());
    expect(recordSecretReadMock).toHaveBeenNthCalledWith(2, {
      ownerType: 'user',
      ownerId: MARKER_USER.id,
    });
  });

  it('propagates an immediate marker write failure without retrying', async () => {
    const failure = Object.assign(new Error('Durable Object unavailable'), { retryable: true });
    const { env, recordSecretReadMock } = makeMarkerEnv(async () => {
      throw failure;
    });

    const outcome = await settle(
      recordEnvironmentSecretRead(env, MARKER_USER, MARKER_ENVIRONMENT_ID)
    );

    expect(outcome).toEqual({ status: 'rejected', error: failure });
    expect(recordSecretReadMock).toHaveBeenCalledTimes(1);
  });

  it('reports the deadline once and leaves no unhandled late rejection', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SEED_TIME_MS);
    const late = Promise.withResolvers<void>();
    const { env } = makeMarkerEnv(() => late.promise);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const pending = settle(recordEnvironmentSecretRead(env, MARKER_USER, MARKER_ENVIRONMENT_ID));
      await vi.advanceTimersByTimeAsync(ENVIRONMENT_SECRET_READ_RECORD_TIMEOUT_MS);
      const outcome = await Promise.race([pending, Promise.resolve('still-pending' as const)]);

      expect(outcome).not.toBe('still-pending');
      if (outcome === 'still-pending' || outcome.status !== 'rejected') {
        throw new Error('expected a TimeoutError rejection');
      }
      expect((outcome.error as DOMException).name).toBe('TimeoutError');

      late.reject(new Error('late marker write failure'));
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      await Promise.resolve();

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
