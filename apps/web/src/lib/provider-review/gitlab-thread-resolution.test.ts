const mockRequestGitLabJson = jest.fn();
const mockFetchMergeRequest = jest.fn();
const mockFetchGitLabUser = jest.fn();
const mockFetchMergeBaseSha = jest.fn();

jest.mock('./gitlab-http', () => ({
  requestGitLabJson: (...args: unknown[]) => mockRequestGitLabJson(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  fetchGitLabMergeBaseSha: (...args: unknown[]) => mockFetchMergeBaseSha(...args),
  fetchGitLabMergeRequest: (...args: unknown[]) => mockFetchMergeRequest(...args),
  fetchGitLabUser: (...args: unknown[]) => mockFetchGitLabUser(...args),
}));

import {
  readGitLabChangedPaths,
  readGitLabThreadResolutionState,
  recheckGitLabCandidate,
  resolveGitLabThread,
  selectGitLabCandidates,
} from './gitlab-thread-resolution';

const PREVIOUS = 'a'.repeat(40);
const PINNED = 'b'.repeat(40);

function note(overrides: Record<string, unknown> = {}) {
  return {
    id: 900,
    body: 'The tenant id is ignored.\nMore detail',
    author: { id: 5, username: 'kilo-bot' },
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    system: false,
    resolvable: true,
    resolved: false,
    position: {
      base_sha: 'c'.repeat(40),
      start_sha: 'c'.repeat(40),
      head_sha: PREVIOUS,
      old_path: 'src/a.ts',
      new_path: 'src/a.ts',
      old_line: null,
      new_line: 10,
    },
    ...overrides,
  };
}

function discussion(notes: unknown[], overrides: Record<string, unknown> = {}) {
  return { id: 'disc-1', individual_note: false, notes, ...overrides };
}

function mergeRequest(overrides: Record<string, unknown> = {}) {
  return { state: 'opened', sha: PINNED, ...overrides };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFetchGitLabUser.mockResolvedValue({ id: 5, username: 'kilo-bot' });
  mockFetchMergeBaseSha.mockResolvedValue(PREVIOUS);
  mockFetchMergeRequest.mockResolvedValue(mergeRequest());
  mockRequestGitLabJson.mockResolvedValue([discussion([note()])]);
});

describe('selectGitLabCandidates', () => {
  it('selects a token-authored, resolvable, un-replied discussion at the prior head', async () => {
    const state = await readGitLabThreadResolutionState({
      accessToken: 'token',
      instanceUrl: 'https://gitlab.example.com',
      projectPath: 'group/repo',
      mrIid: 1,
    });
    expect(selectGitLabCandidates({ state, currentHeadSha: PINNED, maxCandidates: 10 })).toEqual([
      {
        threadId: 'disc-1',
        rootCommentId: '900',
        path: 'src/a.ts',
        line: 10,
        issueExcerpt: 'The tenant id is ignored.',
        rootUpdatedAt: '2026-01-01T00:00:00Z',
        reviewedHeadSha: PREVIOUS,
      },
    ]);
  });

  it('selects a note from an earlier review after an intermediate push', async () => {
    mockRequestGitLabJson.mockResolvedValue([
      discussion([note({ id: 900, position: { ...note().position, head_sha: PREVIOUS } })]),
      discussion([note({ id: 901, position: { ...note().position, head_sha: 'c'.repeat(40) } })], {
        id: 'disc-2',
      }),
    ]);
    const state = await readGitLabThreadResolutionState({
      accessToken: 'token',
      instanceUrl: 'https://gitlab.example.com',
      projectPath: 'group/repo',
      mrIid: 1,
    });
    const candidates = selectGitLabCandidates({
      state,
      currentHeadSha: PINNED,
      maxCandidates: 10,
    });
    expect(candidates.map(candidate => candidate.reviewedHeadSha)).toEqual([
      PREVIOUS,
      'c'.repeat(40),
    ]);
  });

  it('rejects a note anchored at the current head', async () => {
    mockRequestGitLabJson.mockResolvedValue([
      discussion([note({ position: { ...note().position, head_sha: PINNED } })]),
    ]);
    const state = await readGitLabThreadResolutionState({
      accessToken: 'token',
      instanceUrl: 'https://gitlab.example.com',
      projectPath: 'group/repo',
      mrIid: 1,
    });
    expect(selectGitLabCandidates({ state, currentHeadSha: PINNED, maxCandidates: 10 })).toEqual(
      []
    );
  });

  it.each([
    ['another author', [discussion([note({ author: { id: 6, username: 'human' } })])]],
    ['already resolved', [discussion([note({ resolved: true })])]],
    ['not resolvable', [discussion([note({ resolvable: false })])]],
    [
      'the current head',
      [discussion([note({ position: { ...note().position, head_sha: PINNED } })])],
    ],
    ['no diff anchor', [discussion([note({ position: null })])]],
    ['a reply', [discussion([note(), note({ id: 901, author: { id: 6, username: 'human' } })])]],
    ['an individual note', [discussion([note()], { individual_note: true })]],
  ])('rejects a discussion with %s', async (_label, discussions) => {
    mockRequestGitLabJson.mockResolvedValue(discussions);
    const state = await readGitLabThreadResolutionState({
      accessToken: 'token',
      instanceUrl: 'https://gitlab.example.com',
      projectPath: 'group/repo',
      mrIid: 1,
    });
    expect(selectGitLabCandidates({ state, currentHeadSha: PINNED, maxCandidates: 10 })).toEqual(
      []
    );
  });
});

describe('recheckGitLabCandidate', () => {
  const candidate = {
    threadId: 'disc-1',
    rootCommentId: '900',
    path: 'src/a.ts',
    line: 10,
    issueExcerpt: 'The tenant id is ignored.',
    rootUpdatedAt: '2026-01-01T00:00:00Z',
    reviewedHeadSha: PREVIOUS,
  };

  const params = {
    accessToken: 'token',
    instanceUrl: 'https://gitlab.example.com',
    projectPath: 'group/repo',
    mrIid: 1,
    pinnedHeadSha: PINNED,
    tokenUserId: 5,
    candidate,
  };

  it('passes when the merge request, discussion and root are unchanged', async () => {
    mockRequestGitLabJson.mockResolvedValue(discussion([note()]));
    await expect(recheckGitLabCandidate(params)).resolves.toEqual({
      ok: true,
      threadId: 'disc-1',
      rootCommentId: '900',
    });
  });

  it('rejects a moved head', async () => {
    mockFetchMergeRequest.mockResolvedValue(mergeRequest({ sha: 'd'.repeat(40) }));
    await expect(recheckGitLabCandidate(params)).resolves.toEqual({
      ok: false,
      reason: 'head_moved',
    });
  });

  it('rejects a closed merge request', async () => {
    mockFetchMergeRequest.mockResolvedValue(mergeRequest({ state: 'merged' }));
    await expect(recheckGitLabCandidate(params)).resolves.toEqual({
      ok: false,
      reason: 'mr_not_open',
    });
  });

  it('rejects a thread that gained a reply', async () => {
    mockRequestGitLabJson.mockResolvedValue(
      discussion([note(), note({ id: 901, author: { id: 6, username: 'human' } })])
    );
    await expect(recheckGitLabCandidate(params)).resolves.toEqual({
      ok: false,
      reason: 'thread_replied',
    });
  });

  it('rejects an edited root', async () => {
    mockRequestGitLabJson.mockResolvedValue(
      discussion([note({ updated_at: '2026-02-01T00:00:00Z' })])
    );
    await expect(recheckGitLabCandidate(params)).resolves.toEqual({
      ok: false,
      reason: 'root_edited',
    });
  });

  it('starts the discussion read alongside the merge request read', async () => {
    let resolveMr!: (value: unknown) => void;
    let resolveDiscussion!: (value: unknown) => void;
    mockFetchMergeRequest.mockReturnValue(
      new Promise(resolve => {
        resolveMr = resolve;
      })
    );
    mockRequestGitLabJson.mockReturnValue(
      new Promise(resolve => {
        resolveDiscussion = resolve;
      })
    );

    const pending = recheckGitLabCandidate(params);

    expect(mockRequestGitLabJson).toHaveBeenCalledTimes(1);
    expect(mockFetchMergeRequest).toHaveBeenCalledTimes(1);
    resolveMr(mergeRequest());
    resolveDiscussion(discussion([note()]));
    await expect(pending).resolves.toEqual({
      ok: true,
      threadId: 'disc-1',
      rootCommentId: '900',
    });
  });

  it('keeps merge-request rejection ahead of a discussion failure', async () => {
    mockFetchMergeRequest.mockResolvedValue(mergeRequest({ state: 'merged' }));
    mockRequestGitLabJson.mockRejectedValue(new Error('discussion read failed'));
    await expect(recheckGitLabCandidate(params)).resolves.toEqual({
      ok: false,
      reason: 'mr_not_open',
    });

    mockFetchMergeRequest.mockResolvedValue(mergeRequest({ sha: 'd'.repeat(40) }));
    await expect(recheckGitLabCandidate(params)).resolves.toEqual({
      ok: false,
      reason: 'head_moved',
    });
  });

  it('reads the merge request fence fresh on each recheck', async () => {
    mockRequestGitLabJson.mockResolvedValue(discussion([note()]));
    mockFetchMergeRequest
      .mockResolvedValueOnce(mergeRequest())
      .mockResolvedValueOnce(mergeRequest({ sha: 'd'.repeat(40) }));

    await expect(recheckGitLabCandidate(params)).resolves.toMatchObject({ ok: true });
    await expect(recheckGitLabCandidate(params)).resolves.toEqual({
      ok: false,
      reason: 'head_moved',
    });
    expect(mockFetchMergeRequest).toHaveBeenCalledTimes(2);
  });

  it('does not cache a rejected merge request read across rechecks', async () => {
    mockRequestGitLabJson.mockResolvedValue(discussion([note()]));
    mockFetchMergeRequest.mockRejectedValueOnce(new Error('transient MR read failed'));

    await expect(recheckGitLabCandidate(params)).rejects.toThrow('transient MR read failed');

    mockFetchMergeRequest.mockResolvedValueOnce(mergeRequest());
    await expect(recheckGitLabCandidate(params)).resolves.toMatchObject({ ok: true });
    expect(mockFetchMergeRequest).toHaveBeenCalledTimes(2);
  });
});

describe('readGitLabChangedPaths', () => {
  it('returns the changed path set', async () => {
    mockRequestGitLabJson.mockResolvedValue({
      diffs: [{ old_path: 'src/old.ts', new_path: 'src/a.ts' }],
    });
    await expect(
      readGitLabChangedPaths({
        accessToken: 'token',
        instanceUrl: 'https://gitlab.example.com',
        projectPath: 'group/repo',
        baseSha: PREVIOUS,
        headSha: PINNED,
      })
    ).resolves.toEqual(new Set(['src/old.ts', 'src/a.ts']));
  });

  it('returns null when the reviewed head is not an ancestor (force push)', async () => {
    mockFetchMergeBaseSha.mockResolvedValue('d'.repeat(40));
    await expect(
      readGitLabChangedPaths({
        accessToken: 'token',
        instanceUrl: 'https://gitlab.example.com',
        projectPath: 'group/repo',
        baseSha: PREVIOUS,
        headSha: PINNED,
      })
    ).resolves.toBeNull();
    expect(mockRequestGitLabJson).not.toHaveBeenCalled();
  });

  it('returns null when the comparison fails', async () => {
    mockRequestGitLabJson.mockRejectedValue(new Error('compare failed'));
    await expect(
      readGitLabChangedPaths({
        accessToken: 'token',
        instanceUrl: 'https://gitlab.example.com',
        projectPath: 'group/repo',
        baseSha: PREVIOUS,
        headSha: PINNED,
      })
    ).resolves.toBeNull();
  });
});

describe('resolveGitLabThread', () => {
  it('throws when GitLab does not confirm the resolution', async () => {
    mockRequestGitLabJson.mockResolvedValue(discussion([note({ resolved: false })]));
    await expect(
      resolveGitLabThread({
        accessToken: 'token',
        instanceUrl: 'https://gitlab.example.com',
        projectPath: 'group/repo',
        mrIid: 1,
        threadId: 'disc-1',
      })
    ).rejects.toThrow('GitLab did not confirm the resolved discussion');
  });

  it('accepts a confirmed resolution', async () => {
    mockRequestGitLabJson.mockResolvedValue(discussion([note({ resolved: true })]));
    await expect(
      resolveGitLabThread({
        accessToken: 'token',
        instanceUrl: 'https://gitlab.example.com',
        projectPath: 'group/repo',
        mrIid: 1,
        threadId: 'disc-1',
      })
    ).resolves.toBeUndefined();
  });
});
