import type { GitHubEgressFetch } from '@kilocode/github-egress-client';

const mockConstructed = jest.fn();
const mockRequest = jest.fn();
const mockListReviewComments = jest.fn();
const mockReposGet = jest.fn();
const mockGetInstallation = jest.fn();
const mockCreateAppAuth = jest.fn();
const mockInstallationAuth = jest.fn();
const mockEgressForInstallation = jest.fn();

jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn().mockImplementation((options: unknown) => {
    mockConstructed(options);
    return {
      request: mockRequest,
      pulls: { listReviewComments: mockListReviewComments },
      repos: { get: mockReposGet },
      apps: { getInstallation: mockGetInstallation },
    };
  }),
}));

jest.mock('@octokit/auth-app', () => ({
  createAppAuth: (...args: unknown[]) => {
    mockCreateAppAuth(...args);
    return mockInstallationAuth;
  },
}));

jest.mock('./app-selector', () => ({
  getGitHubAppCredentials: async () => ({
    appId: '123',
    privateKey: 'private-key',
    clientId: 'client-id',
    clientSecret: 'client-secret',
  }),
}));

jest.mock('../../github/runtime-authorization', () => ({
  GitHubRuntimeAuthorizationError: class GitHubRuntimeAuthorizationError extends Error {},
  assertGitHubInstallationRuntimeAuthorized: jest.fn(async () => undefined),
}));

jest.mock('./egress', () => ({
  gitHubEgressFetchForInstallation: (...args: unknown[]) => mockEgressForInstallation(...args),
}));

import {
  fetchGitHubInstallationDetails,
  fetchGitHubRepositorySize,
  fetchPRInlineComments,
} from './adapter';

const egress: GitHubEgressFetch = async () => Response.json({});

beforeEach(() => {
  mockConstructed.mockReset();
  mockRequest.mockReset();
  mockListReviewComments.mockReset().mockResolvedValue({ data: [] });
  mockReposGet.mockReset().mockResolvedValue({ data: { size: 1024, default_branch: 'main' } });
  mockGetInstallation.mockReset().mockResolvedValue({
    data: {
      id: 42,
      account: { id: 1, login: 'example-org', type: 'Organization' },
      repository_selection: 'all',
      permissions: {},
      events: [],
      created_at: '2026-01-01T00:00:00Z',
    },
  });
  mockCreateAppAuth.mockReset();
  mockInstallationAuth.mockReset().mockResolvedValue({
    token: 'installation-token',
    expiresAt: '2026-01-01T00:00:00Z',
  });
  mockEgressForInstallation.mockReset().mockResolvedValue(null);
});

describe('installation-token egress routing in the adapter', () => {
  it('keeps the installation mint and its reads direct when the organization is not enrolled', async () => {
    await fetchPRInlineComments('42', 'o', 'r', 1);

    const mintOptions = mockCreateAppAuth.mock.calls[0]?.[0] as { request?: unknown };
    expect(mintOptions.request).toBeUndefined();
    expect(mockConstructed).toHaveBeenCalledWith({
      auth: 'installation-token',
      log: expect.any(Object),
    });
  });

  it('sends both the installation mint and its reads through the egress when enrolled', async () => {
    mockEgressForInstallation.mockResolvedValue(egress);

    await fetchPRInlineComments('42', 'o', 'r', 1);

    expect(mockEgressForInstallation).toHaveBeenCalledWith('42');
    const mintOptions = mockCreateAppAuth.mock.calls[0]?.[0] as { request?: unknown };
    expect(mintOptions.request).toBe(mockRequest);
    expect(mockConstructed).toHaveBeenCalledWith({
      request: { fetch: egress },
      log: expect.any(Object),
    });
    expect(mockConstructed).toHaveBeenCalledWith({
      auth: 'installation-token',
      request: { fetch: egress },
      log: expect.any(Object),
    });
  });

  it('uses a caller-provided egress client for a token-based read', async () => {
    await fetchGitHubRepositorySize({ token: 'installation-token', owner: 'o', repo: 'r', egress });

    expect(mockConstructed).toHaveBeenCalledWith({
      auth: 'installation-token',
      request: { fetch: egress },
      log: expect.any(Object),
    });
  });

  it('keeps a token-based read direct without an egress client', async () => {
    await fetchGitHubRepositorySize({ token: 'installation-token', owner: 'o', repo: 'r' });

    expect(mockConstructed).toHaveBeenCalledWith({
      auth: 'installation-token',
      log: expect.any(Object),
    });
  });
});

describe('App-JWT installation read egress routing in the adapter', () => {
  it('sends the read through the egress when the installation organization is enrolled', async () => {
    mockEgressForInstallation.mockResolvedValue(egress);

    await fetchGitHubInstallationDetails('42');

    expect(mockEgressForInstallation).toHaveBeenCalledWith('42');
    expect(mockInstallationAuth).toHaveBeenCalledWith({ type: 'app' });
    expect(mockConstructed).toHaveBeenCalledWith({
      auth: 'installation-token',
      request: { fetch: egress },
      log: expect.any(Object),
    });
    expect(mockGetInstallation).toHaveBeenCalledWith({ installation_id: 42 });
  });

  it('keeps the read direct when the installation organization is not enrolled', async () => {
    await fetchGitHubInstallationDetails('42');

    expect(mockEgressForInstallation).toHaveBeenCalledWith('42');
    expect(mockConstructed).toHaveBeenCalledWith({
      auth: 'installation-token',
      log: expect.any(Object),
    });
    expect(mockGetInstallation).toHaveBeenCalledWith({ installation_id: 42 });
  });
});
