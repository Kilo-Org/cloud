import type { Octokit } from '@octokit/rest';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';

const mockOctokitOptions = jest.fn();
const mockOctokitConstructor = jest.fn();
const mockRequest = jest.fn();
const mockUpdatePull = jest.fn();
const mockGenerateToken = jest.fn();
const mockEgressForInstallation = jest.fn();

jest.mock('@octokit/rest', () => ({
  Octokit: function MockOctokit(options: unknown) {
    return mockOctokitConstructor(options);
  },
}));

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  generateGitHubInstallationToken: (...args: unknown[]) => mockGenerateToken(...args),
}));

jest.mock('@/lib/integrations/platforms/github/egress', () => ({
  gitHubEgressFetchForInstallation: (...args: unknown[]) => mockEgressForInstallation(...args),
}));

import { fetchGitHubBranchHead, retargetGitHubPullRequestBase } from './github-branch-ops';

const egress: GitHubEgressFetch = async () => Response.json({});

const branchParams = {
  installationId: 'install-1',
  appType: 'standard' as const,
  expectedIntegrationId: 'integration-1',
  repositoryFullName: 'kilo-org/kilocode',
  branch: 'feature',
  purpose: 'agent' as const,
};

const retargetParams = {
  installationId: 'install-1',
  expectedIntegrationId: 'integration-1',
  repositoryFullName: 'kilo-org/kilocode',
  pullNumber: 42,
  base: 'main',
  purpose: 'agent' as const,
};

type RecordedGitHubRequest = { method: string; url: string };
type OctokitOptions = ConstructorParameters<typeof Octokit>[0];
type RealOctokitModule = { Octokit: new (options: OctokitOptions) => Octokit };

const egressDotSegment = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i;
const egressEncodedSeparator = /%2f|%5c/i;

function expectGitHubEgressAllowed(url: string): void {
  const parsed = new URL(url);
  expect(url).not.toContain('#');
  expect(parsed.origin).toBe('https://api.github.com');
  expect(parsed.pathname.startsWith('/')).toBe(true);
  expect(parsed.pathname).not.toContain('//');
  expect(parsed.pathname).not.toMatch(/[\\\t\r\n]/);
  expect(parsed.pathname).not.toMatch(egressDotSegment);
  expect(parsed.pathname).not.toMatch(egressEncodedSeparator);
  expect(parsed.search).toBe('');
  expect(parsed.hash).toBe('');
}

function useRealOctokit(respond: () => Response): RecordedGitHubRequest[] {
  const { Octokit: RealOctokit } = jest.requireActual('@octokit/rest') as RealOctokitModule;
  const requests: RecordedGitHubRequest[] = [];
  const realEgress: GitHubEgressFetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push({ method: request.method, url: request.url });
    return respond();
  };
  mockEgressForInstallation.mockResolvedValue(realEgress);
  mockOctokitConstructor.mockImplementationOnce(
    (options: OctokitOptions) => new RealOctokit(options)
  );
  return requests;
}

beforeEach(() => {
  mockOctokitOptions.mockReset();
  mockOctokitConstructor.mockReset().mockImplementation((options: unknown) => {
    mockOctokitOptions(options);
    return {
      request: mockRequest,
      pulls: { update: mockUpdatePull },
    };
  });
  mockRequest.mockReset().mockResolvedValue({ data: { commit: { sha: 'abc123' } } });
  mockUpdatePull.mockReset().mockResolvedValue({ data: {} });
  mockGenerateToken.mockReset().mockResolvedValue({ token: 'installation-token' });
  mockEgressForInstallation.mockReset().mockResolvedValue(egress);
});

describe('fetchGitHubBranchHead', () => {
  it('routes through the installation egress and bounds token mint and request with one timeout signal', async () => {
    await expect(fetchGitHubBranchHead(branchParams)).resolves.toEqual({ sha: 'abc123' });

    expect(mockEgressForInstallation).toHaveBeenCalledWith('install-1');
    const tokenArgs = mockGenerateToken.mock.calls[0];
    expect(tokenArgs.slice(0, 4)).toEqual(['install-1', 'standard', 'integration-1', 'agent']);
    const signal = tokenArgs[4];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(mockOctokitOptions).toHaveBeenCalledWith({
      auth: 'installation-token',
      request: { fetch: egress, signal },
      log: expect.any(Object),
    });
    expect(mockRequest).toHaveBeenCalledWith('GET /repos/kilo-org/kilocode/branches/feature');
  });

  it.each([
    ['kilo/feat/my-branch', '/repos/kilo-org/kilocode/branches/kilo/feat/my-branch'],
    ['RSO/beaded-honeycup', '/repos/kilo-org/kilocode/branches/RSO/beaded-honeycup'],
  ])(
    'sends the slash-separated branch %s as literal segments through the real Octokit egress path',
    async (branch, expectedPath) => {
      const requests = useRealOctokit(() => Response.json({ commit: { sha: 'abc123' } }));

      await expect(fetchGitHubBranchHead({ ...branchParams, branch })).resolves.toEqual({
        sha: 'abc123',
      });

      expect(requests).toEqual([{ method: 'GET', url: `https://api.github.com${expectedPath}` }]);
      expectGitHubEgressAllowed(requests[0]?.url ?? '');
    }
  );

  it('encodes reserved characters inside branch segments once, without double-encoding', async () => {
    const requests = useRealOctokit(() => Response.json({ commit: { sha: 'abc123' } }));

    await expect(
      fetchGitHubBranchHead({ ...branchParams, branch: 'feat/issue#42?x=1' })
    ).resolves.toEqual({ sha: 'abc123' });

    expect(requests).toEqual([
      {
        method: 'GET',
        url: 'https://api.github.com/repos/kilo-org/kilocode/branches/feat/issue%2342%3Fx%3D1',
      },
    ]);
    expect(requests[0]?.url).not.toContain('%25');
    expectGitHubEgressAllowed(requests[0]?.url ?? '');
  });

  it.each([
    ['feat/{x}', '/repos/kilo-org/kilocode/branches/feat/%7Bx%7D'],
    ['feat/100%', '/repos/kilo-org/kilocode/branches/feat/100%25'],
    ['feat/a b', '/repos/kilo-org/kilocode/branches/feat/a%20b'],
    ['feat/%2e', '/repos/kilo-org/kilocode/branches/feat/%252e'],
    ['feat/:name', '/repos/kilo-org/kilocode/branches/feat/%3Aname'],
  ])(
    'encodes branch %j once through the real Octokit path with no template expansion',
    async (branch, expectedPath) => {
      const requests = useRealOctokit(() => Response.json({ commit: { sha: 'abc123' } }));

      await expect(fetchGitHubBranchHead({ ...branchParams, branch })).resolves.toEqual({
        sha: 'abc123',
      });

      expect(requests).toEqual([{ method: 'GET', url: `https://api.github.com${expectedPath}` }]);
      expectGitHubEgressAllowed(requests[0]?.url ?? '');
    }
  );

  it('returns null for a real 404 branch response and rethrows other HTTP errors', async () => {
    useRealOctokit(
      () =>
        new Response(JSON.stringify({ message: 'Not Found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
    );
    await expect(
      fetchGitHubBranchHead({ ...branchParams, branch: 'feat/missing' })
    ).resolves.toBeNull();

    useRealOctokit(
      () =>
        new Response(JSON.stringify({ message: 'Server Error' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
    );
    await expect(
      fetchGitHubBranchHead({ ...branchParams, branch: 'feat/broken' })
    ).rejects.toMatchObject({ status: 500 });
  });

  it.each(['../main', 'feat/./x', 'feat//x', '', 'feat/a\\b', 'feat/a..b', 'feat/line\nbreak'])(
    'returns null for malformed branch %j without resolving egress or minting a token',
    async branch => {
      await expect(fetchGitHubBranchHead({ ...branchParams, branch })).resolves.toBeNull();

      expect(mockEgressForInstallation).not.toHaveBeenCalled();
      expect(mockGenerateToken).not.toHaveBeenCalled();
      expect(mockOctokitConstructor).not.toHaveBeenCalled();
      expect(mockRequest).not.toHaveBeenCalled();
    }
  );

  it('uses the direct path with a timeout when egress is null', async () => {
    mockEgressForInstallation.mockResolvedValue(null);

    await expect(fetchGitHubBranchHead(branchParams)).resolves.toEqual({ sha: 'abc123' });

    const options = mockOctokitOptions.mock.calls[0]?.[0] as {
      request?: { fetch?: unknown; signal?: unknown };
    };
    expect(options.request?.fetch).toBeUndefined();
    expect(options.request?.signal).toBeInstanceOf(AbortSignal);
  });

  it('propagates egress resolution failures without minting a token or calling GitHub', async () => {
    mockEgressForInstallation.mockRejectedValue(new Error('egress unavailable'));

    await expect(fetchGitHubBranchHead(branchParams)).rejects.toThrow('egress unavailable');

    expect(mockGenerateToken).not.toHaveBeenCalled();
    expect(mockOctokitOptions).not.toHaveBeenCalled();
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('returns null for a missing branch and rethrows other errors', async () => {
    mockRequest.mockRejectedValueOnce({ status: 404 });
    await expect(fetchGitHubBranchHead(branchParams)).resolves.toBeNull();

    mockRequest.mockRejectedValueOnce(new Error('boom'));
    await expect(fetchGitHubBranchHead(branchParams)).rejects.toThrow('boom');
  });

  it.each(['no-slash', 'a/b/c', '.', '..', './repo', 'owner/.', 'owner/..', 'ow\\ner/repo'])(
    'rejects a malformed repository name %j',
    async repositoryFullName => {
      await expect(fetchGitHubBranchHead({ ...branchParams, repositoryFullName })).rejects.toThrow(
        'Expected a GitHub repository as owner/repo'
      );
      expect(mockEgressForInstallation).not.toHaveBeenCalled();
    }
  );
});

describe('retargetGitHubPullRequestBase', () => {
  it('updates the pull request base through the installation egress with a timeout signal', async () => {
    await expect(retargetGitHubPullRequestBase(retargetParams)).resolves.toBeUndefined();

    expect(mockEgressForInstallation).toHaveBeenCalledWith('install-1');
    const tokenArgs = mockGenerateToken.mock.calls[0];
    expect(tokenArgs.slice(0, 4)).toEqual(['install-1', 'standard', 'integration-1', 'agent']);
    const signal = tokenArgs[4];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(mockOctokitOptions).toHaveBeenCalledWith({
      auth: 'installation-token',
      request: { fetch: egress, signal },
      log: expect.any(Object),
    });
    expect(mockUpdatePull).toHaveBeenCalledWith({
      owner: 'kilo-org',
      repo: 'kilocode',
      pull_number: 42,
      base: 'main',
    });
  });

  it('propagates egress resolution failures without calling GitHub', async () => {
    mockEgressForInstallation.mockRejectedValue(new Error('egress misconfigured'));

    await expect(retargetGitHubPullRequestBase(retargetParams)).rejects.toThrow(
      'egress misconfigured'
    );

    expect(mockGenerateToken).not.toHaveBeenCalled();
    expect(mockOctokitOptions).not.toHaveBeenCalled();
    expect(mockUpdatePull).not.toHaveBeenCalled();
  });

  it('rejects a malformed repository name', async () => {
    await expect(
      retargetGitHubPullRequestBase({ ...retargetParams, repositoryFullName: 'no-slash' })
    ).rejects.toThrow('Expected a GitHub repository as owner/repo');
  });
});
