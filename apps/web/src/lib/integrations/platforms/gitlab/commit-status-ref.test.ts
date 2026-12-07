const mockFetchGitLabMergeRequest = jest.fn();
const mockFetchGitLabMergeRequestPipelines = jest.fn();
const mockLogExceptInTest = jest.fn();

jest.mock('./adapter', () => ({
  fetchGitLabMergeRequest: (...args: unknown[]) => mockFetchGitLabMergeRequest(...args),
  fetchGitLabMergeRequestPipelines: (...args: unknown[]) =>
    mockFetchGitLabMergeRequestPipelines(...args),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
}));

import { resolveGitLabCommitStatusRef } from './commit-status-ref';

const HEAD_SHA = '1111111111111111111111111111111111111111';
const OLD_SHA = '2222222222222222222222222222222222222222';

function mergeRequest(overrides: Record<string, unknown> = {}) {
  return {
    sha: HEAD_SHA,
    source_branch: 'feature/widgets',
    source_project_id: 123,
    target_project_id: 123,
    project_id: 123,
    head_pipeline: null,
    ...overrides,
  };
}

function resolve(postedSha: string = HEAD_SHA) {
  return resolveGitLabCommitStatusRef({
    accessToken: 'test-token',
    projectId: 123,
    mergeRequestIid: 7,
    sha: postedSha,
    instanceUrl: 'https://gitlab.example.com',
    fallbackRef: 'feature/stored',
  });
}

describe('resolveGitLabCommitStatusRef', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('uses the head pipeline ref when it belongs to the merge request project', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue(
      mergeRequest({
        head_pipeline: {
          ref: 'refs/merge-requests/7/head',
          sha: HEAD_SHA,
          project_id: 123,
        },
      })
    );

    await expect(resolve()).resolves.toBe('refs/merge-requests/7/head');
    expect(mockFetchGitLabMergeRequest).toHaveBeenCalledWith({
      accessToken: 'test-token',
      projectId: 123,
      mrIid: 7,
      instanceUrl: 'https://gitlab.example.com',
    });
  });

  it('uses the source branch for the current head when no pipeline exists yet', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue(mergeRequest());

    await expect(resolve()).resolves.toBe('feature/widgets');
  });

  it('uses the source branch when the reported head pipeline is still the previous commit', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue(
      mergeRequest({
        head_pipeline: {
          ref: 'refs/merge-requests/7/head',
          sha: OLD_SHA,
          project_id: 123,
        },
      })
    );
    mockFetchGitLabMergeRequestPipelines.mockResolvedValue([]);

    await expect(resolve()).resolves.toBe('feature/widgets');
  });

  it('uses the pipeline of the posted commit when the reported head pipeline is stale', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue(
      mergeRequest({
        head_pipeline: {
          ref: 'refs/merge-requests/7/head',
          sha: OLD_SHA,
          project_id: 123,
        },
      })
    );
    mockFetchGitLabMergeRequestPipelines.mockResolvedValue([
      { id: 3, sha: HEAD_SHA, ref: 'feature/widgets' },
      { id: 1, sha: OLD_SHA, ref: 'refs/merge-requests/7/head' },
    ]);

    await expect(resolve()).resolves.toBe('feature/widgets');
  });

  it('uses the superseded commit pipeline ref after the pipeline ref changes', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue(
      mergeRequest({
        head_pipeline: {
          ref: 'feature/widgets',
          sha: HEAD_SHA,
          project_id: 123,
        },
      })
    );
    mockFetchGitLabMergeRequestPipelines.mockResolvedValue([
      { id: 2, sha: HEAD_SHA, ref: 'feature/widgets' },
      { id: 1, sha: OLD_SHA, ref: 'refs/merge-requests/7/head' },
    ]);

    await expect(resolve(OLD_SHA)).resolves.toBe('refs/merge-requests/7/head');
    expect(mockFetchGitLabMergeRequestPipelines).toHaveBeenCalledWith({
      accessToken: 'test-token',
      projectId: 123,
      mrIid: 7,
      instanceUrl: 'https://gitlab.example.com',
    });
  });

  it('sends no ref for a superseded commit with no pipeline of its own', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue(
      mergeRequest({
        head_pipeline: { ref: 'feature/widgets', sha: HEAD_SHA, project_id: 123 },
      })
    );
    mockFetchGitLabMergeRequestPipelines.mockResolvedValue([
      { id: 2, sha: HEAD_SHA, ref: 'feature/widgets' },
    ]);

    await expect(resolve(OLD_SHA)).resolves.toBeUndefined();
  });

  it('never names a fork branch in the parent project', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue(
      mergeRequest({
        source_branch: 'main',
        source_project_id: 999,
        target_project_id: 123,
        head_pipeline: { ref: 'main', sha: HEAD_SHA, project_id: 999 },
      })
    );

    await expect(resolve()).resolves.toBeUndefined();
  });

  it('uses a merge request pipeline that belongs to the parent project for a fork', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue(
      mergeRequest({
        source_branch: 'main',
        source_project_id: 999,
        target_project_id: 123,
        head_pipeline: {
          ref: 'refs/merge-requests/7/head',
          sha: HEAD_SHA,
          project_id: 123,
        },
      })
    );

    await expect(resolve()).resolves.toBe('refs/merge-requests/7/head');
  });

  it('ignores a fork pipeline for a superseded commit', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue(
      mergeRequest({
        source_branch: 'main',
        source_project_id: 999,
        target_project_id: 123,
        head_pipeline: { ref: 'main', sha: HEAD_SHA, project_id: 999 },
      })
    );
    mockFetchGitLabMergeRequestPipelines.mockResolvedValue([
      { id: 1, sha: OLD_SHA, ref: 'main', project_id: 999 },
    ]);

    await expect(resolve(OLD_SHA)).resolves.toBeUndefined();
  });

  it('uses the review ref when the merge request cannot be read', async () => {
    mockFetchGitLabMergeRequest.mockRejectedValue(new Error('GitLab MR fetch failed: 403'));

    await expect(resolve()).resolves.toBe('feature/stored');
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      '[resolveGitLabCommitStatusRef] Merge request read failed; using the review ref',
      {
        projectId: 123,
        mergeRequestIid: 7,
        sha: HEAD_SHA.substring(0, 8),
        error: 'GitLab MR fetch failed: 403',
      }
    );
  });

  it('lets GitLab resolve the ref when the superseded pipelines cannot be read', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValue(mergeRequest());
    mockFetchGitLabMergeRequestPipelines.mockRejectedValue(
      new Error('GitLab MR pipelines fetch failed: 500')
    );

    await expect(resolve(OLD_SHA)).resolves.toBeUndefined();
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      '[resolveGitLabCommitStatusRef] Merge request pipelines read failed; continuing without them',
      {
        projectId: 123,
        mergeRequestIid: 7,
        sha: OLD_SHA.substring(0, 8),
        error: 'GitLab MR pipelines fetch failed: 500',
      }
    );
  });
});
