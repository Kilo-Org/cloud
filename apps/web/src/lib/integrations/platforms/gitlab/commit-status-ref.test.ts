const mockFetchGitLabMergeRequest = jest.fn();
const mockLogExceptInTest = jest.fn();

jest.mock('./adapter', () => ({
  fetchGitLabMergeRequest: (...args: unknown[]) => mockFetchGitLabMergeRequest(...args),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
}));

import { resolveGitLabCommitStatusRef } from './commit-status-ref';

const ARGS = {
  accessToken: 'test-token',
  projectId: 123,
  mergeRequestIid: 7,
  instanceUrl: 'https://gitlab.example.com',
  fallbackRef: 'feature/stored',
};

describe('resolveGitLabCommitStatusRef', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('uses the merge request head pipeline ref, even when it differs from the source branch', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue({
      head_pipeline: { ref: 'refs/merge-requests/7/head' },
      source_branch: 'feature/widgets',
    });

    await expect(resolveGitLabCommitStatusRef(ARGS)).resolves.toBe('refs/merge-requests/7/head');
    expect(mockFetchGitLabMergeRequest).toHaveBeenCalledWith({
      accessToken: 'test-token',
      projectId: 123,
      mrIid: 7,
      instanceUrl: 'https://gitlab.example.com',
    });
  });

  it('uses the source branch when the merge request has no pipeline', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue({
      head_pipeline: null,
      source_branch: 'feature/widgets',
    });

    await expect(resolveGitLabCommitStatusRef(ARGS)).resolves.toBe('feature/widgets');
  });

  it('uses the review ref when the merge request cannot be read', async () => {
    mockFetchGitLabMergeRequest.mockRejectedValue(new Error('GitLab MR fetch failed: 403'));

    await expect(resolveGitLabCommitStatusRef(ARGS)).resolves.toBe('feature/stored');
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      '[resolveGitLabCommitStatusRef] Merge request read failed; using the review ref',
      {
        projectId: 123,
        mergeRequestIid: 7,
        error: 'GitLab MR fetch failed: 403',
      }
    );
  });

  it('uses the review ref when the merge request names no usable ref', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue({
      head_pipeline: { ref: '   ' },
      source_branch: '',
    });

    await expect(resolveGitLabCommitStatusRef(ARGS)).resolves.toBe('feature/stored');
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      '[resolveGitLabCommitStatusRef] Merge request named no ref',
      { projectId: 123, mergeRequestIid: 7 }
    );
  });
});
