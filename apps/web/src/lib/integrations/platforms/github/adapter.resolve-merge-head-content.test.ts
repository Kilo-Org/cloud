const mockGetCommit = jest.fn();
const mockCompareCommits = jest.fn();

jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn().mockImplementation(() => ({
    git: { getCommit: mockGetCommit },
    repos: { compareCommits: mockCompareCommits },
  })),
}));

jest.mock('@octokit/auth-app', () => ({
  createAppAuth: jest.fn(() => async () => ({
    token: 'installation-token',
    expiresAt: '2099-01-01T00:00:00.000Z',
  })),
}));

jest.mock('../../github/runtime-authorization', () => ({
  assertGitHubInstallationRuntimeAuthorized: jest.fn(),
}));

jest.mock('./app-selector', () => ({
  getGitHubAppCredentials: () => ({
    clientId: 'github-client-id',
    clientSecret: 'github-client-secret',
    appId: '123',
    privateKey: 'private-key',
  }),
}));

import { resolveMergeHeadContent } from './adapter';

const baseArgs = {
  appType: 'standard' as const,
  baseSha: 'base-sha',
  headSha: 'head-sha',
  installationId: '98765',
  owner: 'acme',
  repo: 'widgets',
};

// Every commit in this fake graph is addressed by sha; a merge lists two parents.
// Commits share one tree SHA unless treeBySha overrides or omits (undefined) a commit's tree.
function commitGraph(
  parentsBySha: Record<string, readonly string[]>,
  treeBySha: Record<string, string | undefined> = {}
) {
  mockGetCommit.mockImplementation(async ({ commit_sha }: { commit_sha: string }) => {
    const parents = parentsBySha[commit_sha] ?? [];
    const hasOverride = Object.hasOwn(treeBySha, commit_sha);
    const treeSha = hasOverride ? treeBySha[commit_sha] : 'shared-tree-sha';
    return {
      data: {
        parents: parents.map(sha => ({ sha })),
        ...(treeSha !== undefined ? { tree: { sha: treeSha } } : {}),
      },
    };
  });
}

describe('resolveMergeHeadContent', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCompareCommits.mockResolvedValue({ data: { status: 'behind' } });
  });

  it('reports a head with one parent as no merge without comparing anything', async () => {
    commitGraph({ 'head-sha': ['content-sha'], 'content-sha': ['older-sha'] });

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({ kind: 'not_merge' });
    expect(mockCompareCommits).not.toHaveBeenCalled();
  });

  it('names the merge head and the branch commit it carries', async () => {
    commitGraph({ 'head-sha': ['content-sha', 'base-parent'], 'content-sha': ['older-sha'] });

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({
      kind: 'review_content',
      shas: ['head-sha', 'content-sha'],
    });
    expect(mockCompareCommits).toHaveBeenCalledWith({
      base: 'base-sha',
      head: 'base-parent',
      owner: 'acme',
      repo: 'widgets',
    });
    expect(mockCompareCommits).toHaveBeenCalledWith({
      base: 'content-sha',
      head: 'base-parent',
      owner: 'acme',
      repo: 'widgets',
    });
  });

  it('keeps the whole chain of stacked base-branch merges', async () => {
    commitGraph({
      'head-sha': ['first-merge', 'base-parent-2'],
      'first-merge': ['content-sha', 'base-parent-1'],
      'content-sha': ['older-sha'],
    });

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({
      kind: 'review_content',
      shas: ['head-sha', 'first-merge', 'content-sha'],
    });
    expect(mockCompareCommits).toHaveBeenCalledWith({
      base: 'first-merge',
      head: 'base-parent-2',
      owner: 'acme',
      repo: 'widgets',
    });
    expect(mockCompareCommits).toHaveBeenCalledWith({
      base: 'content-sha',
      head: 'base-parent-1',
      owner: 'acme',
      repo: 'widgets',
    });
  });

  it('reports unreviewed content when a merge takes a branch from outside the base', async () => {
    commitGraph({
      'head-sha': ['content-sha', 'feature-parent'],
      'content-sha': ['older-sha'],
    });
    mockCompareCommits.mockResolvedValue({ data: { status: 'ahead' } });

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({ kind: 'unreviewed_content' });
  });

  it('accepts a second parent identical to the base commit', async () => {
    commitGraph({ 'head-sha': ['content-sha', 'base-parent'], 'content-sha': ['older-sha'] });
    mockCompareCommits.mockResolvedValue({ data: { status: 'identical' } });

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({ kind: 'review_content', shas: ['head-sha', 'content-sha'] });
  });

  it('reports unreviewed content on an evil merge whose tree differs from its first parent', async () => {
    commitGraph(
      { 'head-sha': ['content-sha', 'base-parent'], 'content-sha': ['older-sha'] },
      { 'head-sha': 'evil-tree-sha', 'content-sha': 'clean-tree-sha' }
    );
    mockCompareCommits.mockResolvedValue({ data: { status: 'identical' } });

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({ kind: 'unreviewed_content' });
  });

  it.each(['diverged', 'ahead'] as const)(
    'reports unreviewed content on git merge -s ours when second parent is %s relative to first parent',
    async parentStatus => {
      commitGraph({ 'head-sha': ['content-sha', 'base-parent'], 'content-sha': ['older-sha'] });
      mockCompareCommits.mockImplementation(async ({ base }: { base: string }) => ({
        data: { status: base === 'base-sha' ? 'identical' : parentStatus },
      }));

      const content = await resolveMergeHeadContent(baseArgs);

      expect(content).toEqual({ kind: 'unreviewed_content' });
    }
  );

  it('reports unreviewed content on a stacked git merge -s ours chain', async () => {
    commitGraph({
      'head-sha': ['first-merge', 'base-parent-2'],
      'first-merge': ['content-sha', 'base-parent-1'],
      'content-sha': ['older-sha'],
    });
    mockCompareCommits.mockImplementation(
      async ({ base, head }: { base: string; head: string }) => {
        if (base === 'content-sha' && head === 'base-parent-1') {
          return { data: { status: 'diverged' } };
        }
        return { data: { status: 'behind' } };
      }
    );

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({ kind: 'unreviewed_content' });
  });

  it('reports unreviewed content when a stacked merge chain changes the tree at any link', async () => {
    commitGraph(
      {
        'head-sha': ['first-merge', 'base-parent-2'],
        'first-merge': ['content-sha', 'base-parent-1'],
        'content-sha': ['older-sha'],
      },
      {
        'head-sha': 'evil-tree-sha',
        'first-merge': 'evil-tree-sha',
        'content-sha': 'clean-tree-sha',
      }
    );

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({ kind: 'unreviewed_content' });
  });

  it('reports unreviewed content when the merge commit omits a tree SHA', async () => {
    commitGraph(
      { 'head-sha': ['content-sha', 'base-parent'], 'content-sha': ['older-sha'] },
      { 'head-sha': undefined, 'content-sha': 'clean-tree-sha' }
    );

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({ kind: 'unreviewed_content' });
    expect(mockCompareCommits).not.toHaveBeenCalled();
  });

  it('reports unreviewed content when the first parent omits a tree SHA', async () => {
    commitGraph(
      { 'head-sha': ['content-sha', 'base-parent'], 'content-sha': ['older-sha'] },
      { 'head-sha': 'clean-tree-sha', 'content-sha': undefined }
    );

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({ kind: 'unreviewed_content' });
  });

  it('reports unreviewed content when a merge commit has an empty tree SHA', async () => {
    commitGraph(
      { 'head-sha': ['content-sha', 'base-parent'], 'content-sha': ['older-sha'] },
      { 'head-sha': '', 'content-sha': 'clean-tree-sha' }
    );

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({ kind: 'unreviewed_content' });
  });

  it('reports unreviewed content for octopus merges with more than two parents', async () => {
    commitGraph({
      'head-sha': ['content-sha', 'base-parent', 'extra-parent'],
      'content-sha': ['older-sha'],
    });

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({ kind: 'unreviewed_content' });
    expect(mockCompareCommits).not.toHaveBeenCalled();
  });

  it('reports unreviewed content when a commit cannot be read', async () => {
    mockGetCommit.mockRejectedValue(new Error('github unavailable'));

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({ kind: 'unreviewed_content' });
  });

  it('reports unreviewed content when the merge chain exceeds the walk limit', async () => {
    // Every commit is a merge whose second parent is base content, so only the limit ends the walk.
    const graph: Record<string, readonly string[]> = {};
    let current = 'head-sha';
    for (let depth = 0; depth <= 20; depth += 1) {
      const next = `merge-${depth}`;
      graph[current] = [next, 'base-parent'];
      current = next;
    }
    commitGraph(graph);

    const content = await resolveMergeHeadContent(baseArgs);

    expect(content).toEqual({ kind: 'unreviewed_content' });
  });
});
