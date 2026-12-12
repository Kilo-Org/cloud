import type { Octokit } from '@octokit/rest';
import { fetchGitHubBranchRefSha } from './branch-ref';

const mockRequest = jest.fn();
const octokit = { request: mockRequest } as unknown as Octokit;

beforeEach(() => {
  mockRequest.mockReset();
});

describe('fetchGitHubBranchRefSha', () => {
  it.each(['main', 'feature/x'])('sends the %s ref with literal separators', async branch => {
    mockRequest.mockResolvedValueOnce({ data: { object: { sha: 'a'.repeat(40) } } });
    const signal = AbortSignal.timeout(1_000);

    await expect(
      fetchGitHubBranchRefSha({ octokit, owner: 'acme', repo: 'widgets', branch, signal })
    ).resolves.toBe('a'.repeat(40));

    expect(mockRequest).toHaveBeenCalledWith(`GET /repos/{owner}/{repo}/git/ref/heads/${branch}`, {
      owner: 'acme',
      repo: 'widgets',
      request: { signal },
    });
  });

  it('rejects a traversal branch without a request', async () => {
    await expect(
      fetchGitHubBranchRefSha({ octokit, owner: 'acme', repo: 'widgets', branch: '../main' })
    ).rejects.toThrow('Invalid GitHub ref path component');
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('rejects an empty branch without a request', async () => {
    await expect(
      fetchGitHubBranchRefSha({ octokit, owner: 'acme', repo: 'widgets', branch: '' })
    ).rejects.toThrow('Invalid GitHub ref path component');
    expect(mockRequest).not.toHaveBeenCalled();
  });
});
