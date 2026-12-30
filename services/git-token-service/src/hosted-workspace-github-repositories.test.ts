import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubTokenGenerationError, GitHubTokenService } from './github-token-service.js';
import { HostedWorkspaceGitHubRepositories } from './hosted-workspace-github-repositories.js';
import { GitTokenRPCEntrypoint } from './index.js';
import { InstallationLookupService } from './installation-lookup-service.js';
import { RPC_TEST_PROPS, RPC_TEST_STS_ENV, withCloudAgentRpcTokens } from './rpc-test-auth';
import type * as GitHubEgressModule from './github-egress.js';

vi.mock('./github-egress.js', async importOriginal => {
  const actual = await importOriginal<typeof GitHubEgressModule>();
  const directRoutes = { forInstallation: async () => null };
  return {
    ...actual,
    createGitHubEgressRoutes: ((env, ctx, options) => {
      if (options === undefined && env.HYPERDRIVE === undefined) return directRoutes;
      return actual.createGitHubEgressRoutes(env, ctx, options);
    }) satisfies typeof actual.createGitHubEgressRoutes,
  };
});
vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {
    constructor(
      _ctx: unknown,
      readonly env: unknown
    ) {}
  },
}));

const scope = {
  userId: 'oauth/example',
  organizationId: '00000000-0000-4000-8000-000000000001',
  integrationId: '00000000-0000-4000-8000-000000000002',
  primaryRepo: 'org/main',
};
const lookupScope = {
  userId: scope.userId,
  orgId: scope.organizationId,
  expectedIntegrationId: scope.integrationId,
  githubRepo: scope.primaryRepo,
};
const installation = {
  success: true,
  installationId: '123',
  accountLogin: 'Org',
  githubAppType: 'lite',
  selectedRepositories: null,
} as const;

function repo(id: number, full_name: string, flags = {}) {
  return { id, full_name, private: true, archived: false, disabled: false, ...flags };
}

const primary = repo(101, 'Org/Main');
const additional = repo(202, 'Org/Tools');

function inventory(repositories: ReturnType<typeof repo>[], total_count = repositories.length) {
  return Response.json({ repositories, total_count });
}

async function flushMicrotasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

const githubFetch = vi.fn<typeof fetch>();

function createEntrypoint() {
  return withCloudAgentRpcTokens(
    new GitTokenRPCEntrypoint(
      { props: RPC_TEST_PROPS } as unknown as ExecutionContext,
      RPC_TEST_STS_ENV as unknown as CloudflareEnv
    )
  );
}

describe('hosted workspace GitHub repository RPCs', () => {
  beforeEach(() => {
    githubFetch.mockReset();
    vi.stubGlobal('fetch', githubFetch);
    vi.spyOn(
      InstallationLookupService.prototype,
      'findHostedWorkspaceInstallation'
    ).mockResolvedValue(installation);
    vi.spyOn(InstallationLookupService.prototype, 'findRefreshCandidates').mockResolvedValue({
      success: true,
      candidates: [],
    });
    vi.spyOn(
      GitHubTokenService.prototype,
      'getFreshTokenForRepositorySelection'
    ).mockImplementation(async (_installationId, _appType, selection) =>
      'repositoryNames' in selection ? 'primary-token' : 'ids-token'
    );
    vi.spyOn(GitHubTokenService.prototype, 'getToken').mockResolvedValue('installation-token');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('lists only eligible safe metadata, reusing the requested page as primary proof', async () => {
    githubFetch.mockResolvedValueOnce(
      inventory(
        [
          primary,
          repo(202, 'Org/Tools', { token: 'never release upstream fields' }),
          repo(204, 'Org/Frozen', { archived: true }),
          repo(205, 'Org/Disabled', { disabled: true }),
          repo(206, 'Other/Public', { private: false }),
          repo(207, 'Org/Unsynced'),
        ],
        101
      )
    );
    vi.mocked(
      InstallationLookupService.prototype.findHostedWorkspaceInstallation
    ).mockResolvedValueOnce({
      ...installation,
      selectedRepositories: new Set([
        'org/main',
        'org/tools',
        'org/frozen',
        'org/disabled',
        'other/public',
      ]),
    });

    await expect(
      createEntrypoint().listHostedWorkspaceGitHubRepositories({ ...scope, page: 1 })
    ).resolves.toEqual({
      success: true,
      repositories: [{ id: 202, fullName: 'Org/Tools', private: true }],
      nextPage: 2,
    });
    expect(
      InstallationLookupService.prototype.findHostedWorkspaceInstallation
    ).toHaveBeenCalledExactlyOnceWith(lookupScope);
    expect(githubFetch).toHaveBeenCalledExactlyOnceWith(
      new URL('https://api.github.com/installation/repositories?per_page=100&page=1'),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer installation-token' }),
        redirect: 'manual',
        signal: expect.any(AbortSignal),
      })
    );
    expect(GitHubTokenService.prototype.getFreshTokenForRepositorySelection).not.toHaveBeenCalled();
  });

  it('starts later-page listing and primary verification before either upstream call settles', async () => {
    const pageToken = Promise.withResolvers<string>();
    const primaryToken = Promise.withResolvers<string>();
    const tokenStarts: string[] = [];
    const pending: { url: URL; resolve: (response: Response) => void }[] = [];
    let releaseDirect = false;
    githubFetch.mockImplementation(input => {
      if (releaseDirect) return Promise.resolve(inventory([primary]));
      const url =
        input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
      return new Promise<Response>(resolve => pending.push({ url, resolve }));
    });
    const service = new HostedWorkspaceGitHubRepositories(
      async () => installation,
      {
        getToken: async () => {
          tokenStarts.push('page');
          return pageToken.promise;
        },
        getFreshTokenForRepositorySelection: async (_installationId, _appType, selection) => {
          if (!('repositoryNames' in selection)) throw new Error('unexpected repository selection');
          tokenStarts.push('primary');
          return primaryToken.promise;
        },
      },
      { forInstallation: async () => null }
    );

    const request = service.list({ ...scope, page: 2 });
    await flushMicrotasks();
    const tokenStartsBeforeRelease = tokenStarts.length;
    pageToken.resolve('installation-token');
    primaryToken.resolve('primary-token');
    await flushMicrotasks();
    const fetchStartsBeforeRelease = pending.length;
    if (pending.length === 2) {
      for (const call of pending) {
        call.resolve(
          call.url.searchParams.get('page') === '2'
            ? inventory([additional], 300)
            : inventory([primary])
        );
      }
      await expect(request).resolves.toEqual({
        success: true,
        repositories: [{ id: 202, fullName: 'Org/Tools', private: true }],
        nextPage: 3,
      });
    } else {
      releaseDirect = true;
      for (const call of pending) call.resolve(inventory([additional], 10));
      await request.catch(() => undefined);
    }

    expect(tokenStartsBeforeRelease).toBe(2);
    expect(fetchStartsBeforeRelease).toBe(2);
  });

  it('starts primary and additional repository resolution before either upstream call settles', async () => {
    const primaryToken = Promise.withResolvers<string>();
    const additionalToken = Promise.withResolvers<string>();
    const tokenStarts: string[] = [];
    const pending: { init: RequestInit | undefined; resolve: (response: Response) => void }[] = [];
    let releaseDirect = false;
    githubFetch.mockImplementation((_input, init) => {
      if (releaseDirect) return Promise.resolve(inventory([additional]));
      return new Promise<Response>(resolve => pending.push({ init, resolve }));
    });
    const service = new HostedWorkspaceGitHubRepositories(
      async () => installation,
      {
        getToken: async () => {
          throw new Error('unexpected installation token');
        },
        getFreshTokenForRepositorySelection: async (_installationId, _appType, selection) => {
          if ('repositoryNames' in selection) {
            tokenStarts.push('primary');
            return primaryToken.promise;
          }
          tokenStarts.push('additional');
          return additionalToken.promise;
        },
      },
      { forInstallation: async () => null }
    );

    const request = service.resolve({ ...scope, additionalRepositoryIds: [202] });
    await flushMicrotasks();
    const tokenStartsBeforeRelease = tokenStarts.length;
    primaryToken.resolve('primary-token');
    additionalToken.resolve('ids-token');
    await flushMicrotasks();
    const fetchStartsBeforeRelease = pending.length;
    for (const call of pending) {
      const headers = call.init?.headers as Record<string, string> | undefined;
      call.resolve(
        headers?.Authorization === 'Bearer primary-token'
          ? inventory([primary])
          : inventory([additional])
      );
    }
    if (pending.length === 2) {
      await expect(request).resolves.toEqual({
        success: true,
        primary: { id: 101, fullName: 'Org/Main' },
        additional: [{ id: 202, fullName: 'Org/Tools' }],
      });
    } else {
      releaseDirect = true;
      await request.catch(() => undefined);
    }

    expect(tokenStartsBeforeRelease).toBe(2);
    expect(fetchStartsBeforeRelease).toBe(2);
  });

  it('lists a later page without waiting for a pending primary verification', async () => {
    const primaryToken = Promise.withResolvers<string>();
    const service = new HostedWorkspaceGitHubRepositories(
      async () => installation,
      {
        getToken: async () => 'installation-token',
        getFreshTokenForRepositorySelection: async () => primaryToken.promise,
      },
      { forInstallation: async () => null }
    );
    githubFetch.mockImplementation(async input => {
      const url =
        input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
      if (url.searchParams.get('page') === '2') return inventory([primary], 201);
      return inventory([primary]);
    });

    await expect(service.list({ ...scope, page: 2 })).resolves.toEqual({
      success: true,
      repositories: [],
      nextPage: 3,
    });
    primaryToken.resolve('primary-token');
    await flushMicrotasks();
  });

  it('fails a later page without waiting for a pending primary verification', async () => {
    const primaryToken = Promise.withResolvers<string>();
    const service = new HostedWorkspaceGitHubRepositories(
      async () => installation,
      {
        getToken: async () => 'installation-token',
        getFreshTokenForRepositorySelection: async () => primaryToken.promise,
      },
      { forInstallation: async () => null }
    );
    githubFetch.mockImplementation(async input => {
      const url =
        input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
      if (url.searchParams.get('page') === '2') throw new Error('page failed');
      return inventory([primary]);
    });

    await expect(service.list({ ...scope, page: 2 })).resolves.toEqual({
      success: false,
      reason: 'temporarily_unavailable',
    });
    primaryToken.resolve('primary-token');
    await flushMicrotasks();
  });

  it('rejects an unavailable primary without waiting for a pending additional lookup', async () => {
    const additionalToken = Promise.withResolvers<string>();
    const service = new HostedWorkspaceGitHubRepositories(
      async () => installation,
      {
        getToken: async () => {
          throw new Error('unexpected installation token');
        },
        getFreshTokenForRepositorySelection: async (_installationId, _appType, selection) =>
          'repositoryNames' in selection ? 'primary-token' : additionalToken.promise,
      },
      { forInstallation: async () => null }
    );
    githubFetch
      .mockResolvedValueOnce(inventory([repo(101, 'Org/Main', { archived: true })]))
      .mockResolvedValueOnce(inventory([additional]));

    await expect(service.resolve({ ...scope, additionalRepositoryIds: [202] })).resolves.toEqual({
      success: false,
      reason: 'repository_unavailable',
    });
    additionalToken.resolve('ids-token');
    await flushMicrotasks();
  });

  it('resolves the primary as its own additional ID without waiting for a pending lookup', async () => {
    const additionalToken = Promise.withResolvers<string>();
    const service = new HostedWorkspaceGitHubRepositories(
      async () => installation,
      {
        getToken: async () => {
          throw new Error('unexpected installation token');
        },
        getFreshTokenForRepositorySelection: async (_installationId, _appType, selection) =>
          'repositoryNames' in selection ? 'primary-token' : additionalToken.promise,
      },
      { forInstallation: async () => null }
    );
    githubFetch
      .mockResolvedValueOnce(inventory([primary]))
      .mockResolvedValueOnce(inventory([primary]));

    await expect(service.resolve({ ...scope, additionalRepositoryIds: [101] })).resolves.toEqual({
      success: true,
      primary: { id: 101, fullName: 'Org/Main' },
      additional: [{ id: 101, fullName: 'Org/Main' }],
    });
    additionalToken.resolve('ids-token');
    await flushMicrotasks();
  });

  it('proves the primary is installed even on a later page with no eligible choices', async () => {
    githubFetch.mockResolvedValueOnce(
      inventory([repo(204, 'Org/Frozen', { archived: true })], 201)
    );
    githubFetch.mockResolvedValueOnce(inventory([primary]));

    await expect(
      createEntrypoint().listHostedWorkspaceGitHubRepositories({ ...scope, page: 2 })
    ).resolves.toEqual({
      success: true,
      repositories: [],
      nextPage: 3,
    });
    expect(
      GitHubTokenService.prototype.getFreshTokenForRepositorySelection
    ).toHaveBeenCalledExactlyOnceWith(
      '123',
      'lite',
      { repositoryNames: ['main'] },
      expect.any(AbortSignal)
    );
    expect(githubFetch).toHaveBeenCalledTimes(2);
    expect(githubFetch.mock.calls[0]?.[0]).toEqual(
      new URL('https://api.github.com/installation/repositories?per_page=100&page=2')
    );
    expect(githubFetch.mock.calls[1]?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer primary-token',
    });
  });

  it.each(['list', 'resolve'] as const)(
    'uses independent provider timeouts for each upstream call during %s',
    async operation => {
      const timeouts = vi.spyOn(AbortSignal, 'timeout');
      const rpc = createEntrypoint();
      if (operation === 'list') {
        githubFetch.mockResolvedValueOnce(inventory([additional], 101));
        githubFetch.mockResolvedValueOnce(inventory([primary]));
        await expect(
          rpc.listHostedWorkspaceGitHubRepositories({ ...scope, page: 2 })
        ).resolves.toMatchObject({ success: true });
      } else {
        githubFetch.mockResolvedValueOnce(inventory([primary]));
        githubFetch.mockResolvedValueOnce(inventory([additional]));
        await expect(
          rpc.resolveHostedWorkspaceGitHubRepositories({ ...scope, additionalRepositoryIds: [202] })
        ).resolves.toMatchObject({ success: true });
      }

      const tokenSignals = [
        ...vi.mocked(GitHubTokenService.prototype.getToken).mock.calls.map(call => call[2]),
        ...vi
          .mocked(GitHubTokenService.prototype.getFreshTokenForRepositorySelection)
          .mock.calls.map(call => call[3]),
      ];
      const inventorySignals = githubFetch.mock.calls.map(([, init]) => init?.signal);
      const signals = [...tokenSignals, ...inventorySignals];
      expect(timeouts.mock.calls).toEqual([[4_000], [4_000], [4_000], [4_000]]);
      expect(new Set(signals).size).toBe(4);
      expect(new Set(signals)).toEqual(new Set(timeouts.mock.results.map(result => result.value)));
    }
  );

  it('does not expose the catalog when the previously installed primary is gone', async () => {
    githubFetch.mockResolvedValueOnce(inventory([additional]));
    githubFetch.mockResolvedValueOnce(inventory([]));

    await expect(
      createEntrypoint().listHostedWorkspaceGitHubRepositories({ ...scope, page: 1 })
    ).resolves.toEqual({
      success: false,
      reason: 'repository_unavailable',
    });
  });

  it.each([{ archived: true }, { disabled: true }])(
    'runs additional verification concurrently but ignores its result when the primary is unavailable (%j)',
    async flags => {
      githubFetch.mockResolvedValueOnce(inventory([repo(101, 'Org/Main', flags)]));
      githubFetch.mockResolvedValueOnce(inventory([additional]));
      await expect(
        createEntrypoint().resolveHostedWorkspaceGitHubRepositories({
          ...scope,
          additionalRepositoryIds: [202],
        })
      ).resolves.toEqual({
        success: false,
        reason: 'repository_unavailable',
      });
      expect(
        GitHubTokenService.prototype.getFreshTokenForRepositorySelection
      ).toHaveBeenCalledTimes(2);
    }
  );

  it.each(['list', 'resolve'] as const)(
    'repairs an exact pinned organization login after a GitHub rename during %s',
    async operation => {
      const lookups = vi.mocked(
        InstallationLookupService.prototype.findHostedWorkspaceInstallation
      );
      lookups.mockResolvedValueOnce({ success: false, reason: 'integration_mismatch' });
      vi.mocked(InstallationLookupService.prototype.findRefreshCandidates).mockResolvedValue({
        success: true,
        candidates: [
          {
            integrationId: scope.integrationId,
            installationId: installation.installationId,
            githubAppType: installation.githubAppType,
            accountLogin: 'OldOrg',
          },
        ],
      });
      const refresh = vi
        .spyOn(GitHubTokenService.prototype, 'refreshInstallationAccountLoginIfDue')
        .mockResolvedValue('Org');
      const update = vi
        .spyOn(InstallationLookupService.prototype, 'updateAccountLogin')
        .mockResolvedValue(true);
      vi.spyOn(console, 'log').mockImplementation(() => {});

      const rpc = createEntrypoint();
      if (operation === 'list') {
        githubFetch.mockResolvedValueOnce(inventory([primary, additional]));
        await expect(
          rpc.listHostedWorkspaceGitHubRepositories({ ...scope, page: 1 })
        ).resolves.toEqual({
          success: true,
          repositories: [{ id: 202, fullName: 'Org/Tools', private: true }],
        });
      } else {
        githubFetch.mockResolvedValueOnce(inventory([primary]));
        githubFetch.mockResolvedValueOnce(inventory([additional]));
        await expect(
          rpc.resolveHostedWorkspaceGitHubRepositories({ ...scope, additionalRepositoryIds: [202] })
        ).resolves.toEqual({
          success: true,
          primary: { id: 101, fullName: 'Org/Main' },
          additional: [{ id: 202, fullName: 'Org/Tools' }],
        });
      }

      expect(
        InstallationLookupService.prototype.findRefreshCandidates
      ).toHaveBeenCalledExactlyOnceWith({ ...lookupScope, accessPurpose: 'workflow' }, 'managed');
      expect(refresh).toHaveBeenCalledExactlyOnceWith('123', 'lite', 4_000);
      expect(update).toHaveBeenCalledExactlyOnceWith(scope.integrationId, 'Org');
      expect(lookups.mock.calls).toEqual([[lookupScope], [lookupScope]]);
    }
  );

  it('denies a wrong pin without refreshing or using any other installation', async () => {
    const wrongPin = '00000000-0000-4000-8000-000000000003';
    vi.mocked(
      InstallationLookupService.prototype.findHostedWorkspaceInstallation
    ).mockResolvedValue({ success: false, reason: 'integration_mismatch' });
    const refresh = vi.spyOn(GitHubTokenService.prototype, 'refreshInstallationAccountLoginIfDue');
    const rpc = createEntrypoint();
    for (const result of await Promise.all([
      rpc.listHostedWorkspaceGitHubRepositories({ ...scope, integrationId: wrongPin, page: 1 }),
      rpc.resolveHostedWorkspaceGitHubRepositories({
        ...scope,
        integrationId: wrongPin,
        additionalRepositoryIds: [202],
      }),
    ])) {
      expect(result).toEqual({ success: false, reason: 'access_denied' });
    }
    const repairScope = {
      ...lookupScope,
      expectedIntegrationId: wrongPin,
      accessPurpose: 'workflow',
    };
    expect(vi.mocked(InstallationLookupService.prototype.findRefreshCandidates).mock.calls).toEqual(
      [
        [repairScope, 'managed'],
        [repairScope, 'managed'],
      ]
    );
    expect(refresh).not.toHaveBeenCalled();
    expect(githubFetch).not.toHaveBeenCalled();
    expect(GitHubTokenService.prototype.getFreshTokenForRepositorySelection).not.toHaveBeenCalled();
    expect(GitHubTokenService.prototype.getToken).not.toHaveBeenCalled();
  });

  it.each(['org/..', './main', `${'a'.repeat(101)}/main`, `org/${'a'.repeat(101)}`])(
    'rejects invalid primaryRepo %s before installation lookup',
    async primaryRepo => {
      await expect(
        createEntrypoint().listHostedWorkspaceGitHubRepositories({
          ...scope,
          primaryRepo,
          page: 1,
        })
      ).resolves.toEqual({ success: false, reason: 'access_denied' });
      expect(
        InstallationLookupService.prototype.findHostedWorkspaceInstallation
      ).not.toHaveBeenCalled();
      expect(githubFetch).not.toHaveBeenCalled();
    }
  );

  it('normalizes an uppercase organizationId UUID before installation lookup', async () => {
    githubFetch.mockResolvedValueOnce(inventory([primary]));
    const lowercaseOrganizationId = '00000000-0000-4000-8000-00000000000a';
    const uppercaseOrganizationId = lowercaseOrganizationId.toUpperCase();
    expect(uppercaseOrganizationId).not.toBe(lowercaseOrganizationId);

    await expect(
      createEntrypoint().listHostedWorkspaceGitHubRepositories({
        ...scope,
        organizationId: uppercaseOrganizationId,
        page: 1,
      })
    ).resolves.toEqual({ success: true, repositories: [] });
    expect(
      InstallationLookupService.prototype.findHostedWorkspaceInstallation
    ).toHaveBeenCalledExactlyOnceWith({ ...lookupScope, orgId: lowercaseOrganizationId });
  });

  it('does not attempt login repair when the primary is outside stored repository access', async () => {
    vi.mocked(
      InstallationLookupService.prototype.findHostedWorkspaceInstallation
    ).mockResolvedValue({ success: false, reason: 'repository_not_installed' });

    await expect(
      createEntrypoint().listHostedWorkspaceGitHubRepositories({ ...scope, page: 1 })
    ).resolves.toEqual({ success: false, reason: 'repository_unavailable' });
    expect(InstallationLookupService.prototype.findRefreshCandidates).not.toHaveBeenCalled();
    expect(githubFetch).not.toHaveBeenCalled();
  });

  it('returns the current primary ID for prepare without minting an additional or broad token', async () => {
    const rpc = createEntrypoint();
    githubFetch.mockResolvedValueOnce(inventory([primary]));
    githubFetch.mockResolvedValueOnce(inventory([repo(999, 'Org/Main')]));
    for (const id of [101, 999]) {
      await expect(
        rpc.resolveHostedWorkspaceGitHubRepositories({ ...scope, additionalRepositoryIds: [] })
      ).resolves.toEqual({
        success: true,
        primary: { id, fullName: 'Org/Main' },
        additional: [],
      });
    }
    expect(GitHubTokenService.prototype.getToken).not.toHaveBeenCalled();
    expect(GitHubTokenService.prototype.getFreshTokenForRepositorySelection).toHaveBeenCalledTimes(
      2
    );
    expect(
      GitHubTokenService.prototype.getFreshTokenForRepositorySelection
    ).toHaveBeenNthCalledWith(
      2,
      '123',
      'lite',
      { repositoryNames: ['main'] },
      expect.any(AbortSignal)
    );
  });

  it('resolves the entire requested ID set to canonical locators in the requested order', async () => {
    githubFetch.mockResolvedValueOnce(inventory([primary]));
    githubFetch.mockResolvedValueOnce(inventory([additional, repo(303, 'Org/Library')]));
    await expect(
      createEntrypoint().resolveHostedWorkspaceGitHubRepositories({
        ...scope,
        additionalRepositoryIds: [303, 101, 202],
      })
    ).resolves.toEqual({
      success: true,
      primary: { id: 101, fullName: 'Org/Main' },
      additional: [
        { id: 303, fullName: 'Org/Library' },
        { id: 101, fullName: 'Org/Main' },
        { id: 202, fullName: 'Org/Tools' },
      ],
    });
    expect(
      GitHubTokenService.prototype.getFreshTokenForRepositorySelection
    ).toHaveBeenNthCalledWith(
      2,
      '123',
      'lite',
      { repositoryIds: [303, 101, 202] },
      expect.any(AbortSignal)
    );
  });

  it.each([
    ['missing or outside the exact installation', []],
    ['archived', [repo(202, 'Org/Tools', { archived: true })]],
    ['disabled', [repo(202, 'Org/Tools', { disabled: true })]],
    ['transferred to another owner', [repo(202, 'Other/Tools')]],
    ['replaced with a different ID', [repo(203, 'Org/Tools')]],
    ['renamed to the primary locator between reads', [repo(202, 'Org/Main')]],
  ] as const)('fails the entire set if an additional repository is %s', async (_name, rows) => {
    githubFetch.mockResolvedValueOnce(inventory([primary]));
    githubFetch.mockResolvedValueOnce(inventory([repo(303, 'Org/Library'), ...rows]));
    await expect(
      createEntrypoint().resolveHostedWorkspaceGitHubRepositories({
        ...scope,
        additionalRepositoryIds: [303, 202],
      })
    ).resolves.toEqual({
      success: false,
      reason: 'repository_unavailable',
    });
  });

  it('fails closed when a targeted token cannot be issued for a selected repository', async () => {
    githubFetch.mockResolvedValueOnce(inventory([primary]));
    vi.mocked(GitHubTokenService.prototype.getFreshTokenForRepositorySelection)
      .mockResolvedValueOnce('primary-token')
      .mockRejectedValueOnce(new GitHubTokenGenerationError(422, 'repository_not_installed'));
    await expect(
      createEntrypoint().resolveHostedWorkspaceGitHubRepositories({
        ...scope,
        additionalRepositoryIds: [202],
      })
    ).resolves.toEqual({
      success: false,
      reason: 'repository_unavailable',
    });
  });

  it.each([0, 101, 1.5])('rejects page %s before any lookup or GitHub request', async page => {
    await expect(
      createEntrypoint().listHostedWorkspaceGitHubRepositories({ ...scope, page })
    ).resolves.toEqual({
      success: false,
      reason: 'repository_unavailable',
    });
    expect(
      InstallationLookupService.prototype.findHostedWorkspaceInstallation
    ).not.toHaveBeenCalled();
    expect(githubFetch).not.toHaveBeenCalled();
  });

  it.each(
    [[202, 202], [0], [Number.MAX_SAFE_INTEGER + 1], [1, 2, 3, 4, 5, 6]].map(ids => ({ ids }))
  )('rejects malformed or oversized selection $ids before any lookup', async ({ ids }) => {
    await expect(
      createEntrypoint().resolveHostedWorkspaceGitHubRepositories({
        ...scope,
        additionalRepositoryIds: ids,
      })
    ).resolves.toEqual({
      success: false,
      reason: 'repository_unavailable',
    });
    expect(
      InstallationLookupService.prototype.findHostedWorkspaceInstallation
    ).not.toHaveBeenCalled();
    expect(githubFetch).not.toHaveBeenCalled();
  });

  it.each([
    [
      'provider failure',
      () => Response.json({ message: 'secret upstream detail' }, { status: 503 }),
    ],
    [
      'unknown visibility or availability',
      () => inventory([repo(101, 'Org/Main', { disabled: null })]),
    ],
    [
      'oversized provider payload',
      () =>
        Response.json({
          repositories: [primary],
          total_count: 1,
          padding: 'x'.repeat(1024 * 1024),
        }),
    ],
    ['nonterminal page at the cap', () => inventory([primary], 10_001)],
  ] as const)('fails closed without exposing provider data on %s', async (_name, response) => {
    githubFetch.mockResolvedValueOnce(response());
    await expect(
      createEntrypoint().listHostedWorkspaceGitHubRepositories({ ...scope, page: 100 })
    ).resolves.toEqual({
      success: false,
      reason: 'temporarily_unavailable',
    });
  });

  it('reads the installation inventory through the egress for an enrolled installation', async () => {
    const egressFetch = vi.fn<typeof fetch>(async () => inventory([primary]));
    const forInstallation = vi.fn(async (installationId: string) =>
      installationId === '123' ? egressFetch : null
    );
    const repositories = new HostedWorkspaceGitHubRepositories(
      async () => installation,
      {
        getToken: async () => 'installation-token',
        getFreshTokenForRepositorySelection: async () => 'primary-token',
      },
      { forInstallation }
    );

    await expect(repositories.list({ ...scope, page: 1 })).resolves.toEqual({
      success: true,
      repositories: [],
    });
    expect(egressFetch).toHaveBeenCalledOnce();
    const signal = egressFetch.mock.calls[0]?.[1]?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(forInstallation).toHaveBeenCalledExactlyOnceWith('123', { signal });
    expect(githubFetch).not.toHaveBeenCalled();
  });

  it('keeps an unenrolled installation inventory on the direct path', async () => {
    githubFetch.mockResolvedValueOnce(inventory([primary]));
    const repositories = new HostedWorkspaceGitHubRepositories(
      async () => installation,
      {
        getToken: async () => 'installation-token',
        getFreshTokenForRepositorySelection: async () => 'primary-token',
      },
      { forInstallation: async () => null }
    );

    await expect(repositories.list({ ...scope, page: 1 })).resolves.toMatchObject({
      success: true,
    });
    expect(githubFetch).toHaveBeenCalledOnce();
  });

  it('never falls back to the direct path after an egress refusal', async () => {
    const egressFetch = vi.fn(async () => {
      throw new Error('egress refused');
    });
    const repositories = new HostedWorkspaceGitHubRepositories(
      async () => installation,
      {
        getToken: async () => 'installation-token',
        getFreshTokenForRepositorySelection: async () => 'primary-token',
      },
      { forInstallation: async () => egressFetch }
    );

    await expect(repositories.list({ ...scope, page: 1 })).resolves.toEqual({
      success: false,
      reason: 'temporarily_unavailable',
    });
    expect(egressFetch).toHaveBeenCalledOnce();
    expect(githubFetch).not.toHaveBeenCalled();
  });
});
