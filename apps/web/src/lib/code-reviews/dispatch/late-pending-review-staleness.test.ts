const mockGetIntegrationById = jest.fn();
const mockEnsureGitLabReviewInstance = jest.fn();
const mockResolveGitLabAccessToken = jest.fn();
const mockFetchGitLabMergeRequest = jest.fn();
const mockFetchPullRequestByNumber = jest.fn();

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationById: (...args: unknown[]) => mockGetIntegrationById(...args),
}));

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  fetchPullRequestByNumber: (...args: unknown[]) => mockFetchPullRequestByNumber(...args),
}));

jest.mock('../platform/gitlab-access', () => ({
  ensureGitLabReviewInstance: (...args: unknown[]) => mockEnsureGitLabReviewInstance(...args),
  resolveGitLabAccessToken: (...args: unknown[]) => mockResolveGitLabAccessToken(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  fetchGitLabMergeRequest: (...args: unknown[]) => mockFetchGitLabMergeRequest(...args),
  setCommitStatus: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

import type { CloudAgentCodeReview, PlatformIntegration } from '@kilocode/db/schema';
import { readLateReviewHeadStatus } from './late-pending-review-staleness';

const OWNER = { type: 'user', id: 'user-1', userId: 'user-1' } as const;

function gitLabIntegration(): PlatformIntegration {
  return {
    id: 'integration-1',
    platform: 'gitlab',
    owned_by_user_id: 'user-1',
    owned_by_organization_id: null,
    integration_status: 'active',
    suspended_at: null,
    auth_invalid_at: null,
    github_disconnected_at: null,
  } as PlatformIntegration;
}

function gitLabReview(overrides: Partial<CloudAgentCodeReview> = {}): CloudAgentCodeReview {
  return {
    id: 'review-1',
    platform: 'gitlab',
    platform_integration_id: 'integration-1',
    owned_by_user_id: 'user-1',
    owned_by_organization_id: null,
    repo_full_name: 'o/r',
    pr_number: 7,
    pr_url: 'https://gitlab.com/o/r/-/merge_requests/7',
    head_sha: 'sha-1',
    platform_project_id: 123,
    gitlab_instance_url: 'https://gitlab.com',
    manual_config: null,
    ...overrides,
  } as CloudAgentCodeReview;
}

describe('readLateReviewHeadStatus', () => {
  beforeEach(() => {
    mockGetIntegrationById.mockReset();
    mockEnsureGitLabReviewInstance.mockReset();
    mockResolveGitLabAccessToken.mockReset();
    mockFetchGitLabMergeRequest.mockReset();
    mockFetchPullRequestByNumber.mockReset();

    mockGetIntegrationById.mockResolvedValue(gitLabIntegration());
    mockEnsureGitLabReviewInstance.mockResolvedValue('https://gitlab.com');
    mockResolveGitLabAccessToken.mockResolvedValue('access-token');
  });

  it('reports a merge request at the reviewed commit as current', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue({ state: 'opened', sha: 'sha-1' });

    await expect(readLateReviewHeadStatus(gitLabReview(), OWNER)).resolves.toEqual({
      status: 'current',
    });
  });

  it('reports an opened merge request at a newer commit as a moved head', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue({ state: 'opened', sha: 'sha-2' });

    await expect(readLateReviewHeadStatus(gitLabReview(), OWNER)).resolves.toEqual({
      status: 'stale',
      reason: 'head-moved',
    });
  });

  it('reports a merged merge request as merged at the reviewed commit', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue({ state: 'merged', sha: 'sha-1' });

    await expect(readLateReviewHeadStatus(gitLabReview(), OWNER)).resolves.toEqual({
      status: 'stale',
      reason: 'merged',
    });
  });

  it('reports an unmerged closed merge request as closed at the reviewed commit', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue({ state: 'closed', sha: 'sha-1' });

    await expect(readLateReviewHeadStatus(gitLabReview(), OWNER)).resolves.toEqual({
      status: 'stale',
      reason: 'pull-request-closed',
    });
  });

  it('keeps the closed outcome when the head also moved', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue({ state: 'closed', sha: 'sha-2' });

    await expect(readLateReviewHeadStatus(gitLabReview(), OWNER)).resolves.toEqual({
      status: 'stale',
      reason: 'pull-request-closed',
    });
  });

  it('keeps the merged outcome when the head also moved', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue({ state: 'merged', sha: 'sha-2' });

    await expect(readLateReviewHeadStatus(gitLabReview(), OWNER)).resolves.toEqual({
      status: 'stale',
      reason: 'merged',
    });
  });

  it('compares commits without regard to case or surrounding whitespace', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue({ state: 'opened', sha: '  SHA-1 ' });

    await expect(
      readLateReviewHeadStatus(gitLabReview({ head_sha: 'sha-1' }), OWNER)
    ).resolves.toEqual({ status: 'current' });
  });

  it('treats a locked merge request as inconclusive', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue({ state: 'locked', sha: 'sha-1' });

    await expect(readLateReviewHeadStatus(gitLabReview(), OWNER)).resolves.toEqual({
      status: 'unknown',
    });
  });

  it('treats a response without a head commit as inconclusive', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue({ state: 'opened', sha: undefined });

    await expect(readLateReviewHeadStatus(gitLabReview(), OWNER)).resolves.toEqual({
      status: 'unknown',
    });
  });

  it('treats a failed provider read as inconclusive', async () => {
    mockFetchGitLabMergeRequest.mockRejectedValue(new Error('provider unavailable'));

    await expect(readLateReviewHeadStatus(gitLabReview(), OWNER)).resolves.toEqual({
      status: 'unknown',
    });
  });

  it('treats a missing integration as inconclusive', async () => {
    mockGetIntegrationById.mockResolvedValue(null);

    await expect(readLateReviewHeadStatus(gitLabReview(), OWNER)).resolves.toEqual({
      status: 'unknown',
    });
    expect(mockFetchGitLabMergeRequest).not.toHaveBeenCalled();
  });

  it('forwards the expected integration and code-execution purpose for a delegated GitHub review', async () => {
    mockGetIntegrationById.mockResolvedValue({
      id: 'integration-1',
      platform: 'github',
      platform_installation_id: '123',
      github_app_type: 'standard',
      github_connection_role: 'agent_only',
      owned_by_user_id: 'user-1',
      owned_by_organization_id: null,
      integration_status: 'active',
      suspended_at: null,
      auth_invalid_at: null,
      github_disconnected_at: null,
    } as PlatformIntegration);
    mockFetchPullRequestByNumber.mockResolvedValue({ state: 'open', headSha: 'sha-1' });

    await expect(
      readLateReviewHeadStatus(
        gitLabReview({
          platform: 'github',
          platform_integration_id: 'integration-1',
          platform_project_id: null,
          gitlab_instance_url: null,
        }),
        OWNER
      )
    ).resolves.toEqual({ status: 'current' });

    expect(mockFetchPullRequestByNumber).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedIntegrationId: 'integration-1',
        purpose: 'code_review',
      })
    );
  });
});
