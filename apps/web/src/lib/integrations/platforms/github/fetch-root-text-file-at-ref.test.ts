/**
 * Tests for repository content helpers in `adapter.ts`.
 *
 * The adapter module is globally mocked via Jest config when imported through
 * the `@/` alias, so these tests import via a relative path and mock Octokit.
 */

process.env.GITHUB_APP_ID = 'test-app-id';
process.env.GITHUB_APP_PRIVATE_KEY = 'test-private-key';
process.env.GITHUB_LITE_APP_ID = 'test-lite-app-id';
process.env.GITHUB_LITE_APP_PRIVATE_KEY = 'test-lite-private-key';

const mockRequest = jest.fn();
const mockGet = jest.fn();

jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn().mockImplementation(() => ({
    request: mockRequest,
    repos: { get: mockGet },
  })),
}));

import {
  decodeGitHubBase64Content,
  fetchGitHubRepositorySize,
  fetchGitHubRepositoryDefaultBranchSha,
  fetchGitHubRootTextFileAtRef,
  fetchGitHubRootTextFileWithShaAtRef,
} from './adapter';

function httpError(status: number) {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

beforeEach(() => {
  mockRequest.mockReset();
  mockGet.mockReset();
});

describe('decodeGitHubBase64Content', () => {
  it('decodes base64 content with GitHub line wrapping', () => {
    const encoded = Buffer.from('# Review policy\nFlag only regressions.').toString('base64');

    expect(decodeGitHubBase64Content(`${encoded.slice(0, 12)}\n${encoded.slice(12)}`)).toBe(
      '# Review policy\nFlag only regressions.'
    );
  });
});

describe('fetchGitHubRootTextFileAtRef', () => {
  const params = {
    token: 'mock-token',
    owner: 'acme',
    repo: 'widgets',
    path: 'REVIEW.md',
    ref: 'main',
  };

  it('fetches and decodes a root text file at the requested ref', async () => {
    mockRequest.mockResolvedValueOnce({
      data: {
        type: 'file',
        encoding: 'base64',
        content: Buffer.from('# Review policy\nFlag only regressions.').toString('base64'),
        sha: 'a'.repeat(40),
      },
    });

    const result = await fetchGitHubRootTextFileAtRef(params);

    expect(result).toBe('# Review policy\nFlag only regressions.');
    expect(mockRequest).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/contents/REVIEW.md', {
      owner: 'acme',
      repo: 'widgets',
      ref: 'main',
      request: { signal: expect.any(AbortSignal) },
    });
  });

  it('returns the blob SHA alongside the decoded content', async () => {
    mockRequest.mockResolvedValueOnce({
      data: {
        type: 'file',
        encoding: 'base64',
        content: Buffer.from('# Review policy').toString('base64'),
        sha: 'b'.repeat(40),
      },
    });

    await expect(fetchGitHubRootTextFileWithShaAtRef(params)).resolves.toEqual({
      content: '# Review policy',
      sha: 'b'.repeat(40),
    });
  });

  it('returns an existing empty file with its blob SHA instead of treating it as missing', async () => {
    mockRequest.mockResolvedValueOnce({
      data: {
        type: 'file',
        encoding: 'base64',
        content: '',
        sha: 'c'.repeat(40),
      },
    });

    await expect(fetchGitHubRootTextFileWithShaAtRef(params)).resolves.toEqual({
      content: '',
      sha: 'c'.repeat(40),
    });
  });

  it('keeps a nested content path with literal separators', async () => {
    mockRequest.mockResolvedValueOnce({
      data: {
        type: 'file',
        encoding: 'base64',
        content: Buffer.from('# Nested policy').toString('base64'),
      },
    });

    await expect(fetchGitHubRootTextFileAtRef({ ...params, path: 'docs/REVIEW.md' })).resolves.toBe(
      '# Nested policy'
    );
    expect(mockRequest).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/contents/docs/REVIEW.md', {
      owner: 'acme',
      repo: 'widgets',
      ref: 'main',
      request: { signal: expect.any(AbortSignal) },
    });
  });

  it('returns null for 404 responses', async () => {
    mockRequest.mockRejectedValueOnce(httpError(404));

    await expect(fetchGitHubRootTextFileAtRef(params)).resolves.toBeNull();
  });

  it('returns null for directory responses', async () => {
    mockRequest.mockResolvedValueOnce({ data: [] });

    await expect(fetchGitHubRootTextFileAtRef(params)).resolves.toBeNull();
  });

  it('returns null for unsupported non-base64 file responses', async () => {
    mockRequest.mockResolvedValueOnce({
      data: {
        type: 'file',
        encoding: 'none',
        content: 'plain text',
      },
    });

    await expect(fetchGitHubRootTextFileAtRef(params)).resolves.toBeNull();
  });

  it('throws non-404 API failures', async () => {
    const error = httpError(500);
    mockRequest.mockRejectedValueOnce(error);

    await expect(fetchGitHubRootTextFileAtRef(params)).rejects.toBe(error);
  });
});

it('resolves the default branch head with literal ref separators', async () => {
  mockGet.mockResolvedValueOnce({ data: { default_branch: 'policy/main' } });
  mockRequest.mockResolvedValueOnce({ data: { object: { sha: 'a'.repeat(40) } } });
  await expect(
    fetchGitHubRepositoryDefaultBranchSha({
      token: 'synthetic-token',
      owner: 'acme',
      repo: 'guidelines',
    })
  ).resolves.toBe('a'.repeat(40));
  expect(mockGet).toHaveBeenCalledWith({
    owner: 'acme',
    repo: 'guidelines',
    request: { signal: expect.any(AbortSignal) },
  });
  expect(mockRequest).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/git/ref/heads/policy/main', {
    owner: 'acme',
    repo: 'guidelines',
    request: { signal: expect.any(AbortSignal) },
  });
});

describe('fetchGitHubRepositorySize', () => {
  const params = {
    token: 'mock-token',
    owner: 'acme',
    repo: 'widgets',
  };

  it('fetches and formats the repository size reported in KiB', async () => {
    mockGet.mockResolvedValueOnce({ data: { size: 102_400 } });

    await expect(fetchGitHubRepositorySize(params)).resolves.toBe('100 MiB');
    expect(mockGet).toHaveBeenCalledWith({ owner: 'acme', repo: 'widgets' });
  });

  it('formats zero-sized repositories explicitly', async () => {
    mockGet.mockResolvedValueOnce({ data: { size: 0 } });

    await expect(fetchGitHubRepositorySize(params)).resolves.toBe('0 MiB');
  });
});
