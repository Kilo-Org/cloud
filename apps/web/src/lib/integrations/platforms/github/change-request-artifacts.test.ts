/**
 * Tests for the change-request artifact helpers in `adapter.ts`.
 *
 * The adapter module is globally mocked via Jest config when imported through
 * the `@/` alias, so these tests import via a relative path and mock Octokit.
 */

process.env.GITHUB_APP_ID = 'test-app-id';
process.env.GITHUB_APP_PRIVATE_KEY = 'test-private-key';
process.env.GITHUB_LITE_APP_ID = 'test-lite-app-id';
process.env.GITHUB_LITE_APP_PRIVATE_KEY = 'test-lite-private-key';

const mockRequest = jest.fn();
const mockCreateRef = jest.fn();
const mockCreatePull = jest.fn();
const mockListPulls = jest.fn();
const mockListFiles = jest.fn();
const mockCompareCommits = jest.fn();

jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn().mockImplementation(() => ({
    request: mockRequest,
    git: { createRef: mockCreateRef },
    pulls: { create: mockCreatePull, list: mockListPulls, listFiles: mockListFiles },
    repos: { compareCommits: mockCompareCommits },
  })),
}));

import {
  compareGitHubCommits,
  createGitHubBranch,
  createGitHubBranchLegacy,
  createGitHubPullRequest,
  createOrUpdateGitHubRootTextFile,
  createOrUpdateGitHubRootTextFileLegacy,
  fetchGitHubPullRequestChangedFiles,
  fetchGitHubPullRequestForHeadBranch,
} from './adapter';

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

beforeEach(() => {
  mockRequest.mockReset();
  mockCreateRef.mockReset();
  mockCreatePull.mockReset();
  mockListPulls.mockReset();
  mockListFiles.mockReset();
  mockCompareCommits.mockReset();
});

describe('createGitHubBranch', () => {
  const params = {
    token: 'mock-token',
    owner: 'acme',
    repo: 'widgets',
    branchName: 'review/fix-1',
    baseSha: 'a'.repeat(40),
  };

  it('creates the branch at the validated base commit without re-resolving the base ref', async () => {
    mockCreateRef.mockResolvedValueOnce({ data: {} });

    await expect(createGitHubBranch(params)).resolves.toEqual({
      created: true,
      branchHeadSha: 'a'.repeat(40),
    });

    expect(mockRequest).not.toHaveBeenCalled();
    expect(mockCreateRef).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'widgets',
      ref: 'refs/heads/review/fix-1',
      sha: 'a'.repeat(40),
      request: { signal: expect.any(AbortSignal) },
    });
  });

  it('reports the existing branch head on a 422 reference-already-exists response', async () => {
    mockCreateRef.mockRejectedValueOnce(httpError(422, 'Reference already exists'));
    mockRequest.mockResolvedValueOnce({ data: { object: { sha: 'b'.repeat(40) } } });

    await expect(createGitHubBranch(params)).resolves.toEqual({
      created: false,
      branchHeadSha: 'b'.repeat(40),
    });
    expect(mockRequest).toHaveBeenCalledWith(
      'GET /repos/{owner}/{repo}/git/ref/heads/review/fix-1',
      {
        owner: 'acme',
        repo: 'widgets',
        request: { signal: expect.any(AbortSignal) },
      }
    );
  });
});

describe('createGitHubBranchLegacy', () => {
  const params = {
    token: 'mock-token',
    owner: 'acme',
    repo: 'widgets',
    branchName: 'review/fix-1',
    baseBranch: 'main',
  };

  it('resolves the base branch head at call time and tolerates an existing branch', async () => {
    mockRequest.mockResolvedValueOnce({ data: { object: { sha: 'a'.repeat(40) } } });
    mockCreateRef.mockRejectedValueOnce(httpError(422, 'Reference already exists'));

    await expect(createGitHubBranchLegacy(params)).resolves.toBeUndefined();

    expect(mockRequest).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/git/ref/heads/main', {
      owner: 'acme',
      repo: 'widgets',
      request: { signal: expect.any(AbortSignal) },
    });
    expect(mockCreateRef).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'widgets',
      ref: 'refs/heads/review/fix-1',
      sha: 'a'.repeat(40),
      request: { signal: expect.any(AbortSignal) },
    });
  });

  it('creates the branch from the resolved base head', async () => {
    mockRequest.mockResolvedValueOnce({ data: { object: { sha: 'b'.repeat(40) } } });
    mockCreateRef.mockResolvedValueOnce({ data: {} });

    await expect(createGitHubBranchLegacy(params)).resolves.toBeUndefined();
    expect(mockCreateRef).toHaveBeenCalledWith(expect.objectContaining({ sha: 'b'.repeat(40) }));
  });
});

describe('createOrUpdateGitHubRootTextFileLegacy', () => {
  const params = {
    token: 'mock-token',
    owner: 'acme',
    repo: 'widgets',
    path: 'REVIEW.md',
    branch: 'review/fix-1',
    message: 'Update review policy',
    content: '# Review policy\nFlag only regressions.',
  };

  it('writes with the current file SHA on the task branch', async () => {
    mockRequest.mockResolvedValueOnce({
      data: {
        type: 'file',
        encoding: 'base64',
        sha: 'branch-current-sha',
        content: 'b2xkIGNvbnRlbnQ=',
      },
    });
    mockRequest.mockResolvedValueOnce({ data: {} });

    await expect(createOrUpdateGitHubRootTextFileLegacy(params)).resolves.toBeUndefined();

    expect(mockRequest).toHaveBeenNthCalledWith(1, 'GET /repos/{owner}/{repo}/contents/REVIEW.md', {
      owner: 'acme',
      repo: 'widgets',
      ref: 'review/fix-1',
      request: { signal: expect.any(AbortSignal) },
    });
    expect(mockRequest).toHaveBeenNthCalledWith(2, 'PUT /repos/{owner}/{repo}/contents/REVIEW.md', {
      owner: 'acme',
      repo: 'widgets',
      branch: 'review/fix-1',
      message: 'Update review policy',
      content: Buffer.from(params.content, 'utf8').toString('base64'),
      sha: 'branch-current-sha',
      request: { signal: expect.any(AbortSignal) },
    });
  });

  it('makes no commit when the branch file already equals the target content', async () => {
    mockRequest.mockResolvedValueOnce({
      data: {
        type: 'file',
        encoding: 'base64',
        sha: 'branch-current-sha',
        content: Buffer.from(params.content, 'utf8').toString('base64'),
      },
    });

    await expect(createOrUpdateGitHubRootTextFileLegacy(params)).resolves.toBeUndefined();
    expect(mockRequest).toHaveBeenCalledTimes(1);
  });
});

describe('createOrUpdateGitHubRootTextFile', () => {
  const params = {
    token: 'mock-token',
    owner: 'acme',
    repo: 'widgets',
    path: 'REVIEW.md',
    branch: 'review/fix-1',
    message: 'Update review policy',
    content: '# Review policy\nFlag only regressions.',
    expectedBlobSha: 'base-blob-sha',
  };

  it('writes with the expected base blob SHA when the branch content differs', async () => {
    mockRequest.mockResolvedValueOnce({
      data: { type: 'file', encoding: 'base64', sha: 'branch-sha', content: 'b2xkIGNvbnRlbnQ=' },
    });
    mockRequest.mockResolvedValueOnce({ data: {} });

    await expect(createOrUpdateGitHubRootTextFile(params)).resolves.toBeUndefined();

    expect(mockRequest).toHaveBeenNthCalledWith(1, 'GET /repos/{owner}/{repo}/contents/REVIEW.md', {
      owner: 'acme',
      repo: 'widgets',
      ref: 'review/fix-1',
      request: { signal: expect.any(AbortSignal) },
    });
    expect(mockRequest).toHaveBeenNthCalledWith(2, 'PUT /repos/{owner}/{repo}/contents/REVIEW.md', {
      owner: 'acme',
      repo: 'widgets',
      branch: 'review/fix-1',
      message: 'Update review policy',
      content: Buffer.from(params.content, 'utf8').toString('base64'),
      sha: 'base-blob-sha',
      request: { signal: expect.any(AbortSignal) },
    });
  });

  it('keeps a nested content path with literal separators on both calls', async () => {
    mockRequest.mockResolvedValueOnce({ data: [] });
    mockRequest.mockResolvedValueOnce({ data: {} });

    await expect(
      createOrUpdateGitHubRootTextFile({ ...params, path: 'docs/REVIEW.md' })
    ).resolves.toBeUndefined();

    expect(mockRequest).toHaveBeenNthCalledWith(
      1,
      'GET /repos/{owner}/{repo}/contents/docs/REVIEW.md',
      {
        owner: 'acme',
        repo: 'widgets',
        ref: 'review/fix-1',
        request: { signal: expect.any(AbortSignal) },
      }
    );
    expect(mockRequest).toHaveBeenNthCalledWith(
      2,
      'PUT /repos/{owner}/{repo}/contents/docs/REVIEW.md',
      {
        owner: 'acme',
        repo: 'widgets',
        branch: 'review/fix-1',
        message: 'Update review policy',
        content: Buffer.from(params.content, 'utf8').toString('base64'),
        sha: 'base-blob-sha',
        request: { signal: expect.any(AbortSignal) },
      }
    );
  });

  it('makes no commit when the decoded branch file already equals the wanted content', async () => {
    mockRequest.mockResolvedValueOnce({
      data: {
        type: 'file',
        encoding: 'base64',
        sha: 'sha-1',
        content: Buffer.from(params.content, 'utf8').toString('base64'),
      },
    });

    await expect(createOrUpdateGitHubRootTextFile(params)).resolves.toBeUndefined();

    expect(mockRequest).toHaveBeenCalledTimes(1);
  });

  it('creates the file without a SHA when the base had no file', async () => {
    mockRequest.mockRejectedValueOnce(httpError(404, 'Not Found'));
    mockRequest.mockResolvedValueOnce({ data: {} });

    await expect(
      createOrUpdateGitHubRootTextFile({ ...params, expectedBlobSha: null })
    ).resolves.toBeUndefined();

    expect(mockRequest).toHaveBeenNthCalledWith(2, 'PUT /repos/{owner}/{repo}/contents/REVIEW.md', {
      owner: 'acme',
      repo: 'widgets',
      branch: 'review/fix-1',
      message: 'Update review policy',
      content: Buffer.from(params.content, 'utf8').toString('base64'),
      request: { signal: expect.any(AbortSignal) },
    });
  });

  it.each([409, 422])(
    'maps a %i sha-mismatch PUT rejection to a content write conflict',
    async status => {
      const githubError = httpError(status, 'sha does not match');
      mockRequest.mockResolvedValueOnce({
        data: { type: 'file', encoding: 'base64', sha: 'branch-sha', content: 'b2xkIGNvbnRlbnQ=' },
      });
      mockRequest.mockRejectedValueOnce(githubError);

      await expect(createOrUpdateGitHubRootTextFile(params)).rejects.toMatchObject({
        name: 'GitHubContentWriteConflictError',
        cause: githubError,
      });
    }
  );

  it('rethrows a non-sha 409 or 422 rejection unchanged', async () => {
    const githubError = httpError(422, 'Branch not found');
    mockRequest.mockResolvedValueOnce({
      data: { type: 'file', encoding: 'base64', sha: 'branch-sha', content: 'b2xkIGNvbnRlbnQ=' },
    });
    mockRequest.mockRejectedValueOnce(githubError);

    await expect(createOrUpdateGitHubRootTextFile(params)).rejects.toBe(githubError);
  });

  it('maps a nested 422 sha detail and a missing-sha rejection to a content write conflict', async () => {
    const nested = Object.assign(httpError(422, 'Validation Failed'), {
      response: { data: { errors: [{ resource: 'Contents', field: 'sha', code: 'missing' }] } },
    });
    const supplied = httpError(422, 'Invalid request. "sha" wasn\'t supplied.');
    for (const githubError of [nested, supplied]) {
      mockRequest.mockResolvedValueOnce({
        data: { type: 'file', encoding: 'base64', sha: 'branch-sha', content: 'b2xkIGNvbnRlbnQ=' },
      });
      mockRequest.mockRejectedValueOnce(githubError);

      await expect(createOrUpdateGitHubRootTextFile(params)).rejects.toMatchObject({
        name: 'GitHubContentWriteConflictError',
        cause: githubError,
      });
    }
  });
});

describe('createGitHubPullRequest', () => {
  it('sends the deadline signal when opening the pull request', async () => {
    mockCreatePull.mockResolvedValueOnce({ data: { number: 7, html_url: 'pr-url' } });

    await expect(
      createGitHubPullRequest({
        token: 'mock-token',
        owner: 'acme',
        repo: 'widgets',
        title: 'Fix review pipeline',
        body: 'Automated fix',
        headBranch: 'review/fix-1',
        baseBranch: 'main',
      })
    ).resolves.toEqual({ number: 7, url: 'pr-url' });

    expect(mockCreatePull).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'widgets',
      title: 'Fix review pipeline',
      body: 'Automated fix',
      head: 'review/fix-1',
      base: 'main',
      request: { signal: expect.any(AbortSignal) },
    });
  });
});

describe('fetchGitHubPullRequestForHeadBranch', () => {
  it('prefers an open pull over a newer closed one and filters server-side on head', async () => {
    mockListPulls.mockResolvedValueOnce({
      data: [
        {
          number: 42,
          state: 'closed',
          html_url: 'https://github.com/acme/widgets/pull/42',
          base: { ref: 'main', sha: 'base-1' },
          head: { ref: 'review/fix-1', sha: 'head-1' },
        },
        {
          number: 7,
          state: 'open',
          html_url: 'https://github.com/acme/widgets/pull/7',
          base: { ref: 'main', sha: 'base-2' },
          head: { ref: 'review/fix-1', sha: 'head-2' },
        },
        {
          number: 9,
          state: 'open',
          html_url: 'https://github.com/acme/widgets/pull/9',
          base: { ref: 'main', sha: 'base-3' },
          head: { ref: 'other-branch', sha: 'head-3' },
        },
      ],
    });

    await expect(
      fetchGitHubPullRequestForHeadBranch({
        token: 'mock-token',
        owner: 'acme',
        repo: 'widgets',
        headBranch: 'review/fix-1',
      })
    ).resolves.toEqual({
      number: 7,
      url: 'https://github.com/acme/widgets/pull/7',
      state: 'open',
      baseBranch: 'main',
      baseSha: 'base-2',
      headSha: 'head-2',
    });

    expect(mockListPulls).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'widgets',
      state: 'all',
      head: 'acme:review/fix-1',
      per_page: 100,
      request: { signal: expect.any(AbortSignal) },
    });
  });

  it('returns null when no pull matches the head branch', async () => {
    mockListPulls.mockResolvedValueOnce({ data: [] });

    await expect(
      fetchGitHubPullRequestForHeadBranch({
        token: 'mock-token',
        owner: 'acme',
        repo: 'widgets',
        headBranch: 'review/fix-1',
      })
    ).resolves.toBeNull();
  });
});

describe('fetchGitHubPullRequestChangedFiles', () => {
  it('keeps a malformed changed-file entry as a rejectable value', async () => {
    mockListFiles.mockResolvedValueOnce({
      data: [{ filename: 'REVIEW.md', status: 'added' }, { status: 'added' }],
    });

    await expect(
      fetchGitHubPullRequestChangedFiles({
        token: 'mock-token',
        owner: 'acme',
        repo: 'widgets',
        pullNumber: 7,
      })
    ).resolves.toEqual([
      { filename: 'REVIEW.md', status: 'added', previousFilename: null },
      { filename: '', status: '', previousFilename: null },
    ]);
  });

  it('returns changed files with status and previous filename', async () => {
    mockListFiles.mockResolvedValueOnce({
      data: [
        { filename: 'REVIEW.md', status: 'renamed', previous_filename: 'docs/OLD.md' },
        { filename: 'src/app.ts', status: 'modified' },
      ],
    });

    await expect(
      fetchGitHubPullRequestChangedFiles({
        token: 'mock-token',
        owner: 'acme',
        repo: 'widgets',
        pullNumber: 7,
      })
    ).resolves.toEqual([
      { filename: 'REVIEW.md', status: 'renamed', previousFilename: 'docs/OLD.md' },
      { filename: 'src/app.ts', status: 'modified', previousFilename: null },
    ]);
    expect(mockListFiles).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'widgets',
      pull_number: 7,
      per_page: 100,
      page: 1,
      request: { signal: expect.any(AbortSignal) },
    });
  });
});

describe('compareGitHubCommits', () => {
  it('returns the comparison status and changed file names', async () => {
    mockCompareCommits.mockResolvedValueOnce({
      data: {
        status: 'ahead',
        files: [{ filename: 'REVIEW.md', status: 'modified' }],
      },
    });

    await expect(
      compareGitHubCommits({
        token: 'mock-token',
        owner: 'acme',
        repo: 'widgets',
        baseSha: 'base-sha',
        headSha: 'head-sha',
      })
    ).resolves.toEqual({
      status: 'ahead',
      files: [{ filename: 'REVIEW.md', status: 'modified', previousFilename: null }],
    });
    expect(mockCompareCommits).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'widgets',
      base: 'base-sha',
      head: 'head-sha',
      request: { signal: expect.any(AbortSignal) },
    });
  });
});
