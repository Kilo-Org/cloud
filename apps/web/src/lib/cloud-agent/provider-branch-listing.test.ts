import { describe, expect, it, beforeEach } from '@jest/globals';
import { initTRPC, TRPCError } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import type { PlatformIntegration } from '@kilocode/db/schema';
import { trpcErrorFormatter } from '@kilocode/web-shared/lib/trpc/transport';
import { GitLabBranchesFetchError } from '@/lib/integrations/platforms/gitlab/adapter';
import {
  GITHUB_LISTING_BUDGET_MESSAGE,
  GitHubListingBudgetExceededError,
} from '@/lib/integrations/platforms/github/listing-budget';
import { getProviderBranchHead, listProviderRepositoryBranches } from './provider-branch-listing';

const mockGetIntegrationForOwner = jest.fn();
const mockGetIntegrationsByOrganization = jest.fn();
const mockGetValidGitLabToken = jest.fn();
const mockFetchGitLabBranches = jest.fn();
const mockListGitHubBranches = jest.fn();
const mockGetGitHubIntegrationById = jest.fn();
const mockFetchGitHubBranchHead = jest.fn();
const mockFetchGitLabBranchHead = jest.fn();
const mockLogExceptInTest = jest.fn();

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationForOwner: (...args: unknown[]) => mockGetIntegrationForOwner(...args),
  getIntegrationsByOrganization: (...args: unknown[]) => mockGetIntegrationsByOrganization(...args),
  getGitHubIntegrationById: (...args: unknown[]) => mockGetGitHubIntegrationById(...args),
}));

jest.mock('@/lib/cloud-agent/github-branch-ops', () => ({
  fetchGitHubBranchHead: (...args: unknown[]) => mockFetchGitHubBranchHead(...args),
}));

jest.mock('@/lib/integrations/github-apps-service', () => ({
  listBranches: (...args: unknown[]) => mockListGitHubBranches(...args),
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getValidGitLabToken: (...args: unknown[]) => mockGetValidGitLabToken(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  ...jest.requireActual('@/lib/integrations/platforms/gitlab/adapter'),
  fetchGitLabBranches: (...args: unknown[]) => mockFetchGitLabBranches(...args),
  fetchGitLabBranchHead: (...args: unknown[]) => mockFetchGitLabBranchHead(...args),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
  warnExceptInTest: () => {},
}));

const integrationRow = {
  id: 'intg_1',
  platform: 'gitlab',
  integration_status: 'active',
  owned_by_user_id: 'user_1',
  owned_by_organization_id: null,
  metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
  repositories: [{ id: 7, name: 'repo', full_name: 'group/repo', private: true }],
} as unknown as PlatformIntegration;

beforeEach(() => {
  jest.clearAllMocks();
  mockGetIntegrationForOwner.mockResolvedValue(integrationRow);
  mockGetValidGitLabToken.mockResolvedValue('glpat-mock-token');
  mockFetchGitLabBranches.mockResolvedValue([
    { name: 'main', default: true, protected: true },
    { name: 'feature/deploy', default: false, protected: false },
  ]);
});

describe('listProviderRepositoryBranches (gitlab)', () => {
  it('authorizes the project against the integration repository cache before listing', async () => {
    const listing = await listProviderRepositoryBranches({
      platform: 'gitlab',
      userId: 'user_1',
      repositoryFullName: 'group/repo',
    });

    expect(listing).toEqual({
      defaultBranch: 'main',
      branches: ['main', 'feature/deploy'],
      truncated: false,
    });
    expect(mockFetchGitLabBranches).toHaveBeenCalledWith(
      'glpat-mock-token',
      'group/repo',
      'https://gitlab.example.com'
    );
  });

  it('refuses a project outside the connected repositories before any provider call', async () => {
    await expect(
      listProviderRepositoryBranches({
        platform: 'gitlab',
        userId: 'user_1',
        repositoryFullName: 'other/project',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(mockGetValidGitLabToken).not.toHaveBeenCalled();
    expect(mockFetchGitLabBranches).not.toHaveBeenCalled();
  });
});

/** Octokit's RequestError carries the refusal status; the personal path reads only that. */
function githubRefusal(status: number, message = 'GitHub refused the request') {
  return Object.assign(new Error(message), { status });
}

const githubIpAllowListResponse =
  'The organization has an IP allow list enabled, and 192.0.2.1 is not permitted.';

/** What `githubAppsService.listBranches` throws once its pagination budget trips. */
function githubListingBudgetTrpcError() {
  return new TRPCError({
    code: 'PAYLOAD_TOO_LARGE',
    message: GITHUB_LISTING_BUDGET_MESSAGE,
    cause: new GitHubListingBudgetExceededError(
      'GitHub pagination limit exceeded: branch listing returned more than 100 pages'
    ),
  });
}

describe('listProviderRepositoryBranches (github refusals)', () => {
  const githubIntegration = {
    ...integrationRow,
    platform: 'github',
  } as unknown as PlatformIntegration;

  beforeEach(() => {
    mockGetIntegrationForOwner.mockResolvedValue(githubIntegration);
  });

  it('maps a blocked repository (403) to FORBIDDEN instead of a 500', async () => {
    mockListGitHubBranches.mockRejectedValue(githubRefusal(403, 'Repository access blocked'));

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'blocked/repo',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('answers a listing past the pagination budget as PAYLOAD_TOO_LARGE', async () => {
    mockListGitHubBranches.mockRejectedValue(githubListingBudgetTrpcError());

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      message: GITHUB_LISTING_BUDGET_MESSAGE,
    });
  });

  it('keeps a secondary-rate-limited 403 retryable instead of FORBIDDEN', async () => {
    mockListGitHubBranches.mockRejectedValue(
      githubRefusal(403, 'You have exceeded a secondary rate limit.')
    );

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
  });

  it('keeps a primary-rate-limited 403 retryable', async () => {
    mockListGitHubBranches.mockRejectedValue(
      Object.assign(new Error('API rate limit exceeded'), {
        status: 403,
        response: { headers: { 'x-ratelimit-remaining': '0' } },
      })
    );

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
  });

  it('keeps a 429 refusal retryable', async () => {
    mockListGitHubBranches.mockRejectedValue(githubRefusal(429, 'Too Many Requests'));

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
  });

  it('maps a missing repository (404) to NOT_FOUND instead of a 500', async () => {
    mockListGitHubBranches.mockRejectedValue(githubRefusal(404, 'Not Found'));

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'missing/repo',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('answers a server-side GitHub failure (5xx) retryably instead of a 500', async () => {
    mockListGitHubBranches.mockRejectedValue(githubRefusal(500, 'Server Error'));

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('answers a 502 retryably', async () => {
    mockListGitHubBranches.mockRejectedValue(githubRefusal(502, 'Bad Gateway'));

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('rethrows a transport failure with no status unchanged', async () => {
    const failure = new TypeError('fetch failed');
    mockListGitHubBranches.mockRejectedValue(failure);

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toBe(failure);
  });

  it('rethrows a branch-mapping defect unchanged instead of blaming the provider', async () => {
    mockListGitHubBranches.mockResolvedValue({ branches: null });

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toBeInstanceOf(TypeError);
  });

  it('maps a refused installation credential (401) to the reconnect state', async () => {
    mockListGitHubBranches.mockRejectedValue(githubRefusal(401, 'Bad credentials'));

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('maps a legally blocked repository (451) to FORBIDDEN', async () => {
    mockListGitHubBranches.mockRejectedValue(githubRefusal(451, 'Repository access blocked'));

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'blocked/repo',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('returns the listing when GitHub accepts the request', async () => {
    mockListGitHubBranches.mockResolvedValue({
      branches: [
        { name: 'main', isDefault: true },
        { name: 'dev', isDefault: false },
      ],
    });

    const listing = await listProviderRepositoryBranches({
      platform: 'github',
      userId: 'user_1',
      repositoryFullName: 'octocat/hello',
    });

    expect(listing).toEqual({ defaultBranch: 'main', branches: ['main', 'dev'], truncated: false });
  });
});

describe('listProviderRepositoryBranches (gitlab refusals)', () => {
  it('maps a personal 403 from GitLab to FORBIDDEN instead of a 500', async () => {
    mockFetchGitLabBranches.mockRejectedValue(
      new GitLabBranchesFetchError(403, 'GitLab branches fetch failed: 403')
    );

    await expect(
      listProviderRepositoryBranches({
        platform: 'gitlab',
        userId: 'user_1',
        repositoryFullName: 'group/repo',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('maps a refused credential to the reconnect state', async () => {
    mockFetchGitLabBranches.mockRejectedValue(
      new GitLabBranchesFetchError(401, 'GitLab branches fetch failed: 401')
    );

    await expect(
      listProviderRepositoryBranches({
        platform: 'gitlab',
        userId: 'user_1',
        repositoryFullName: 'group/repo',
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('maps an organization connection 403 to the reconnect state', async () => {
    mockFetchGitLabBranches.mockRejectedValue(
      new GitLabBranchesFetchError(403, 'GitLab branches fetch failed: 403')
    );

    await expect(
      listProviderRepositoryBranches({
        platform: 'gitlab',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'group/repo',
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('maps a 404 from GitLab to NOT_FOUND instead of a 500', async () => {
    mockFetchGitLabBranches.mockRejectedValue(
      new GitLabBranchesFetchError(404, 'GitLab branches fetch failed: 404')
    );

    await expect(
      listProviderRepositoryBranches({
        platform: 'gitlab',
        userId: 'user_1',
        repositoryFullName: 'group/repo',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('maps any other GitLab failure to a retryable BAD_GATEWAY', async () => {
    mockFetchGitLabBranches.mockRejectedValue(
      new GitLabBranchesFetchError(500, 'GitLab branches fetch failed: 500')
    );

    await expect(
      listProviderRepositoryBranches({
        platform: 'gitlab',
        userId: 'user_1',
        repositoryFullName: 'group/repo',
      })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
  });
});

/** One healthy organization GitHub installation; `id` orders the walk. */
function organizationInstallation(id: string, cachedRepository: string | null) {
  return {
    ...integrationRow,
    id,
    platform: 'github',
    suspended_at: null,
    auth_invalid_at: null,
    repositories: cachedRepository
      ? [{ id: 1, name: cachedRepository.split('/')[1], full_name: cachedRepository }]
      : [],
  } as unknown as PlatformIntegration;
}

function customOrganizationInstallation(id: string, cachedRepository: string | null) {
  return {
    ...organizationInstallation(id, cachedRepository),
    github_app_type: 'custom',
    github_connection_role: 'agent_only',
  } as unknown as PlatformIntegration;
}

describe('listProviderRepositoryBranches (organization github installations)', () => {
  const listing = {
    branches: [
      { name: 'main', isDefault: true },
      { name: 'release', isDefault: false },
    ],
  };

  // The cache decides the order: the installation that lists the repository
  // goes first, so an unchanged expectation on the first call pins the walk.
  beforeEach(() => {
    mockGetIntegrationsByOrganization.mockResolvedValue([
      organizationInstallation('intg_first', 'octocat/hello'),
      organizationInstallation('intg_second', null),
    ]);
  });

  it('skips a leading custom installation and lists branches from the built-in one', async () => {
    mockGetIntegrationsByOrganization.mockResolvedValue([
      customOrganizationInstallation('intg_custom', 'octocat/hello'),
      organizationInstallation('intg_builtin', 'octocat/hello'),
    ]);
    mockListGitHubBranches.mockResolvedValue(listing);

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
      })
    ).resolves.toEqual({
      defaultBranch: 'main',
      branches: ['main', 'release'],
      truncated: false,
    });
    expect(mockListGitHubBranches).toHaveBeenCalledTimes(1);
    expect(mockListGitHubBranches).toHaveBeenCalledWith(
      { type: 'org', id: 'org_1' },
      'intg_builtin',
      'octocat/hello',
      'agent'
    );
  });

  it('treats a custom-only organization as having no built-in GitHub connection', async () => {
    mockGetIntegrationsByOrganization.mockResolvedValue([
      customOrganizationInstallation('intg_custom', 'octocat/hello'),
    ]);

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'No GitHub connection found for this account. Connect GitHub first.',
    });
    expect(mockListGitHubBranches).not.toHaveBeenCalled();
  });

  it('ends retryable when every installation is rate-limited', async () => {
    mockListGitHubBranches.mockRejectedValue(
      githubRefusal(403, 'You have exceeded a secondary rate limit.')
    );

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
      message: 'GitHub is limiting requests. Try again in a moment.',
    });
    expect(mockListGitHubBranches).toHaveBeenCalledTimes(2);
  });

  it('stops on an oversized listing instead of walking to another installation', async () => {
    // The service layer raised this TRPCError, so the walk must not read it as
    // an unreachable-repository refusal.
    mockListGitHubBranches.mockRejectedValue(githubListingBudgetTrpcError());

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      message: GITHUB_LISTING_BUDGET_MESSAGE,
    });
    expect(mockListGitHubBranches).toHaveBeenCalledTimes(1);
  });

  it('recovers from a rate-limited installation that a later one can still list', async () => {
    mockListGitHubBranches
      .mockRejectedValueOnce(githubRefusal(403, 'You have exceeded a secondary rate limit.'))
      .mockResolvedValueOnce(listing);

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
      })
    ).resolves.toEqual({
      defaultBranch: 'main',
      branches: ['main', 'release'],
      truncated: false,
    });
    expect(mockListGitHubBranches).toHaveBeenCalledTimes(2);
  });

  it('ends retryable when the primary rate limit is exhausted', async () => {
    mockListGitHubBranches.mockRejectedValue(
      Object.assign(new Error('API rate limit exceeded'), {
        status: 403,
        response: { headers: { 'x-ratelimit-remaining': '0' } },
      })
    );

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
    expect(mockListGitHubBranches).toHaveBeenCalledTimes(2);
  });

  it('treats a 429 refusal as the retryable state, not an unreachable installation', async () => {
    mockListGitHubBranches.mockRejectedValue(githubRefusal(429, 'Too Many Requests'));

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
    expect(mockListGitHubBranches).toHaveBeenCalledTimes(2);
  });

  it('prefers the retryable state over the install message when one installation is limited', async () => {
    mockListGitHubBranches
      .mockRejectedValueOnce(githubRefusal(404, 'Not Found'))
      .mockRejectedValueOnce(githubRefusal(429, 'Too Many Requests'));

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
    expect(mockListGitHubBranches).toHaveBeenCalledTimes(2);
  });

  it('walks past a refused installation credential to the one that can list', async () => {
    mockListGitHubBranches
      .mockRejectedValueOnce(githubRefusal(401, 'Bad credentials'))
      .mockResolvedValueOnce(listing);

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
      })
    ).resolves.toEqual({
      defaultBranch: 'main',
      branches: ['main', 'release'],
      truncated: false,
    });
    expect(mockListGitHubBranches).toHaveBeenCalledTimes(2);
  });

  it('answers the reconnect state when every installation credential is refused', async () => {
    mockListGitHubBranches.mockRejectedValue(githubRefusal(401, 'Bad credentials'));

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(mockListGitHubBranches).toHaveBeenCalledTimes(2);
  });

  it('prefers the retryable state over the reconnect state when one installation is limited', async () => {
    mockListGitHubBranches
      .mockRejectedValueOnce(githubRefusal(401, 'Bad credentials'))
      .mockRejectedValueOnce(githubRefusal(429, 'Too Many Requests'));

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
    expect(mockListGitHubBranches).toHaveBeenCalledTimes(2);
  });

  it('still walks past a permission 403 and keeps the install message when every installation refuses', async () => {
    mockListGitHubBranches.mockRejectedValue(githubRefusal(403, 'Repository access blocked'));

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
      })
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message:
        'This repository is not available in any connected GitHub installation. Install the GitHub App on the account that owns it.',
    });
    expect(mockListGitHubBranches).toHaveBeenCalledTimes(2);
  });

  it('still falls through a 404 to the installation that can list the repository', async () => {
    mockListGitHubBranches
      .mockRejectedValueOnce(githubRefusal(404, 'Not Found'))
      .mockResolvedValueOnce(listing);

    await expect(
      listProviderRepositoryBranches({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
      })
    ).resolves.toEqual({
      defaultBranch: 'main',
      branches: ['main', 'release'],
      truncated: false,
    });
    expect(mockListGitHubBranches).toHaveBeenCalledTimes(2);
  });
});

describe('getProviderBranchHead', () => {
  const githubIntegration = {
    ...integrationRow,
    id: 'intg_github_exact',
    platform: 'github',
    platform_installation_id: 'install_1',
    github_app_type: 'standard',
    suspended_at: null,
    auth_invalid_at: null,
    github_disconnected_at: null,
    repositories: [{ id: 1, name: 'repo', full_name: 'acme/repo', private: true }],
  } as unknown as PlatformIntegration;

  it('uses the exact supplied integration instead of reselecting by repository', async () => {
    mockGetGitHubIntegrationById.mockResolvedValue(githubIntegration);
    mockFetchGitHubBranchHead.mockResolvedValue({ sha: 'a'.repeat(40) });

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'acme/repo',
        branch: 'feat',
        githubIntegrationId: 'intg_github_exact',
      })
    ).resolves.toEqual({ sha: 'a'.repeat(40) });

    expect(mockGetGitHubIntegrationById).toHaveBeenCalledWith(
      { type: 'user', id: 'user_1' },
      'intg_github_exact'
    );
    expect(mockGetIntegrationForOwner).not.toHaveBeenCalled();
    expect(mockFetchGitHubBranchHead).toHaveBeenCalledWith(
      expect.objectContaining({
        installationId: 'install_1',
        expectedIntegrationId: 'intg_github_exact',
        branch: 'feat',
        purpose: 'agent',
      })
    );
  });

  it('rejects an explicit custom GitHub App selection with a countable reason code', async () => {
    mockGetGitHubIntegrationById.mockResolvedValue({
      ...githubIntegration,
      github_app_type: 'custom',
    });

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'acme/repo',
        branch: 'feat',
        githubIntegrationId: 'intg_github_exact',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Custom GitHub Apps are not supported by this action',
    });
    expect(mockFetchGitHubBranchHead).not.toHaveBeenCalled();
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'cloud_agent.github_branch_head_denied',
        reason: 'custom_github_app_unsupported',
      })
    );
  });

  it('returns the explicit missing state for an unpushed branch', async () => {
    mockGetGitHubIntegrationById.mockResolvedValue(githubIntegration);
    mockFetchGitHubBranchHead.mockResolvedValue(null);

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'acme/repo',
        branch: 'feat',
        githubIntegrationId: 'intg_github_exact',
      })
    ).resolves.toEqual({ missing: true });
  });

  it('maps a missing GitLab branch to missing rather than a provider default', async () => {
    mockFetchGitLabBranchHead.mockResolvedValue(null);
    mockGetValidGitLabToken.mockResolvedValue('glpat-mock-token');

    await expect(
      getProviderBranchHead({
        platform: 'gitlab',
        userId: 'user_1',
        repositoryFullName: 'group/repo',
        branch: 'feat',
      })
    ).resolves.toEqual({ missing: true });
  });

  it('maps a refused credential on the exact supplied integration to the reconnect state', async () => {
    mockGetGitHubIntegrationById.mockResolvedValue(githubIntegration);
    mockFetchGitHubBranchHead.mockRejectedValue(githubRefusal(401, 'Bad credentials'));

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'acme/repo',
        branch: 'feat',
        githubIntegrationId: 'intg_github_exact',
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Your GitHub connection is no longer valid. Reconnect GitHub and try again.',
    });
  });

  it('reports a GitHub organization IP allow-list denial on the exact integration', async () => {
    mockGetGitHubIntegrationById.mockResolvedValue(githubIntegration);
    mockFetchGitHubBranchHead.mockRejectedValue(githubRefusal(403, githubIpAllowListResponse));
    const t = initTRPC.create({ errorFormatter: trpcErrorFormatter });
    const response = await fetchRequestHandler({
      endpoint: '/trpc',
      req: new Request('http://example.com/trpc/branchHead'),
      router: t.router({
        branchHead: t.procedure.query(() =>
          getProviderBranchHead({
            platform: 'github',
            userId: 'user_1',
            organizationId: 'org_1',
            repositoryFullName: 'o/r',
            branch: 'feat',
            githubIntegrationId: githubIntegration.id,
          })
        ),
      }),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        message:
          'The GitHub organization IP allow list blocks Kilo from reading this branch. Ask a GitHub organization administrator to review the allow list.',
        data: { code: 'FORBIDDEN', upstreamCode: 'github_ip_allow_list' },
      },
    });
    expect(mockLogExceptInTest.mock.calls).toEqual([
      ['{"event":"cloud_agent.github_branch_head_denied","reason":"github_ip_allow_list"}'],
    ]);
  });

  it.each([
    [403, 'Resource not accessible by integration'],
    [500, githubIpAllowListResponse],
  ])('leaves an unrelated GitHub error (%s) unchanged', async (status, message) => {
    mockGetGitHubIntegrationById.mockResolvedValue(githubIntegration);
    const failure = githubRefusal(status, message);
    mockFetchGitHubBranchHead.mockRejectedValue(failure);

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'o/r',
        branch: 'feat',
        githubIntegrationId: githubIntegration.id,
      })
    ).rejects.toBe(failure);
  });

  it('maps a refused credential on a personal connection to the reconnect state', async () => {
    mockGetIntegrationForOwner.mockResolvedValue(githubIntegration);
    mockFetchGitHubBranchHead.mockRejectedValue(githubRefusal(401, 'Bad credentials'));

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'acme/repo',
        branch: 'feat',
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Your GitHub connection is no longer valid. Reconnect GitHub and try again.',
    });

    expect(mockGetIntegrationForOwner).toHaveBeenCalledWith(
      { type: 'user', id: 'user_1' },
      'github'
    );
  });

  it('rethrows a non-refusal failure on a personal connection unchanged', async () => {
    mockGetIntegrationForOwner.mockResolvedValue(githubIntegration);
    const failure = new TypeError('fetch failed');
    mockFetchGitHubBranchHead.mockRejectedValue(failure);

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'acme/repo',
        branch: 'feat',
      })
    ).rejects.toBe(failure);
  });

  it('keeps a rate limit retryable on a personal connection', async () => {
    mockGetIntegrationForOwner.mockResolvedValue(githubIntegration);
    mockFetchGitHubBranchHead.mockRejectedValue(githubRefusal(429, 'Too Many Requests'));

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'acme/repo',
        branch: 'feat',
      })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
  });

  it('keeps a rate limit retryable on an exact supplied integration', async () => {
    mockGetGitHubIntegrationById.mockResolvedValue(githubIntegration);
    mockFetchGitHubBranchHead.mockRejectedValue(githubRefusal(429, 'Too Many Requests'));

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        repositoryFullName: 'acme/repo',
        branch: 'feat',
        githubIntegrationId: 'intg_github_exact',
      })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
  });
});

describe('getProviderBranchHead (organization github installations)', () => {
  /** The head walk needs an installation id, which the listing rows leave off. */
  function headInstallation(id: string, cachedRepository: string | null, installationId: string) {
    return {
      ...organizationInstallation(id, cachedRepository),
      platform_installation_id: installationId,
    } as unknown as PlatformIntegration;
  }

  // The cache decides the order: the installation that lists the repository
  // goes first, so an unchanged expectation on the first call pins the walk.
  beforeEach(() => {
    mockGetIntegrationsByOrganization.mockResolvedValue([
      headInstallation('intg_first', 'octocat/hello', 'install_first'),
      headInstallation('intg_second', null, 'install_second'),
    ]);
  });

  it('skips a leading custom installation and reads the branch head from the built-in one', async () => {
    mockGetIntegrationsByOrganization.mockResolvedValue([
      {
        ...customOrganizationInstallation('intg_custom', 'octocat/hello'),
        platform_installation_id: 'install_custom',
      },
      headInstallation('intg_builtin', 'octocat/hello', 'install_builtin'),
    ]);
    mockFetchGitHubBranchHead.mockResolvedValue({ sha: 'b'.repeat(40) });

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
        branch: 'feat',
      })
    ).resolves.toEqual({ sha: 'b'.repeat(40) });

    expect(mockFetchGitHubBranchHead).toHaveBeenCalledTimes(1);
    expect(mockFetchGitHubBranchHead).toHaveBeenCalledWith(
      expect.objectContaining({
        installationId: 'install_builtin',
        expectedIntegrationId: 'intg_builtin',
      })
    );
  });

  it('falls through a refused credential to the installation that resolves the branch', async () => {
    mockFetchGitHubBranchHead
      .mockRejectedValueOnce(githubRefusal(401, 'Bad credentials'))
      .mockResolvedValueOnce({ sha: 'b'.repeat(40) });

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
        branch: 'feat',
      })
    ).resolves.toEqual({ sha: 'b'.repeat(40) });

    expect(mockFetchGitHubBranchHead).toHaveBeenCalledTimes(2);
    expect(mockFetchGitHubBranchHead).toHaveBeenLastCalledWith(
      expect.objectContaining({ installationId: 'install_second' })
    );
  });

  it('reports the reconnect state when every installation refuses the credential', async () => {
    mockFetchGitHubBranchHead.mockRejectedValue(githubRefusal(401, 'Bad credentials'));

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
        branch: 'feat',
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Your GitHub connection is no longer valid. Reconnect GitHub and try again.',
    });

    expect(mockFetchGitHubBranchHead).toHaveBeenCalledTimes(2);
  });

  it('keeps the retryable rate limit ahead of the reconnect state', async () => {
    mockFetchGitHubBranchHead
      .mockRejectedValueOnce(githubRefusal(401, 'Bad credentials'))
      .mockRejectedValueOnce(githubRefusal(429, 'Too Many Requests'));

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
        branch: 'feat',
      })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });

    expect(mockFetchGitHubBranchHead).toHaveBeenCalledTimes(2);
  });

  it('keeps trying installations after an IP allow-list denial', async () => {
    mockFetchGitHubBranchHead
      .mockRejectedValueOnce(githubRefusal(403, githubIpAllowListResponse))
      .mockResolvedValueOnce({ sha: 'b'.repeat(40) });

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'o/r',
        branch: 'feat',
      })
    ).resolves.toEqual({ sha: 'b'.repeat(40) });
  });

  it('reports the IP allow-list denial when the fallback installation gets a 404', async () => {
    mockFetchGitHubBranchHead
      .mockRejectedValueOnce(githubRefusal(403, githubIpAllowListResponse))
      .mockResolvedValueOnce(null);

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
        branch: 'feat',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message:
        'The GitHub organization IP allow list blocks Kilo from reading this branch. Ask a GitHub organization administrator to review the allow list.',
    });
    expect(mockFetchGitHubBranchHead).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ installationId: 'install_first' })
    );
    expect(mockFetchGitHubBranchHead).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ installationId: 'install_second' })
    );
    expect(mockLogExceptInTest.mock.calls).toEqual([
      ['{"event":"cloud_agent.github_branch_head_denied","reason":"github_ip_allow_list"}'],
    ]);
  });

  it('reports a missing branch without an IP allow-list denial', async () => {
    mockFetchGitHubBranchHead.mockResolvedValueOnce(null);

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'octocat/hello',
        branch: 'feat',
      })
    ).resolves.toEqual({ missing: true });
    expect(mockFetchGitHubBranchHead).toHaveBeenCalledTimes(1);
    expect(mockLogExceptInTest).not.toHaveBeenCalled();
  });

  it('reports an IP allow-list denial when no installation can read the repository', async () => {
    mockFetchGitHubBranchHead
      .mockRejectedValueOnce(githubRefusal(403, githubIpAllowListResponse))
      .mockRejectedValueOnce(githubRefusal(403, 'Resource not accessible by integration'));

    await expect(
      getProviderBranchHead({
        platform: 'github',
        userId: 'user_1',
        organizationId: 'org_1',
        repositoryFullName: 'o/r',
        branch: 'feat',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', cause: { upstreamCode: 'github_ip_allow_list' } });
  });
});
