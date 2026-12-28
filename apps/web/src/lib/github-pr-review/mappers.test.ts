import { REVIEW_SIDES } from '@kilocode/app-shared/pr-review';

import {
  buildChecksResult,
  buildFilesPage,
  buildOverviewDto,
  buildReviewThreadsResult,
  sliceFileLines,
} from './mappers';
import {
  FILE_LINES_MAX,
  FILES_MAX_PAGES,
  GITHUB_PR_REVIEW_OVERVIEW_STATES,
  GITHUB_PR_REVIEW_REVIEWER_STATES,
  GITHUB_PR_REVIEW_REVIEW_DECISIONS,
  GitHubPrReviewOverviewStateSchema,
  GitHubPrReviewReviewDecisionSchema,
  GitHubPrReviewReviewThreadSchema,
  GitHubPrReviewReviewerStateSchema,
} from './dtos';

describe('buildOverviewDto', () => {
  const basePr = {
    number: 12,
    title: 'Fix the flux capacitor',
    body: 'It was broken',
    user: { login: 'octocat', avatar_url: 'https://avatars.example/octocat' },
    state: 'open' as const,
    draft: false,
    base: { ref: 'main', repo: { full_name: 'kilo/flux' } },
    head: { ref: 'feature/fix', sha: 'abc123', repo: { full_name: 'kilo/flux' } },
    node_id: 'PR_node',
    commits: 3,
    changed_files: 5,
    additions: 100,
    deletions: 20,
    mergeable: true,
    mergeable_state: 'clean',
    auto_merge: { merge_method: 'squash' },
    created_at: '2026-03-01T12:00:00Z',
    updated_at: '2026-03-02T09:30:00Z',
  };

  it('returns overview DTO with all required fields populated', () => {
    const dto = buildOverviewDto({
      pr: basePr,
      repo: {
        allow_merge_commit: true,
        allow_squash_merge: true,
        allow_rebase_merge: true,
        allow_auto_merge: true,
        delete_branch_on_merge: true,
        allow_update_branch: true,
        permissions: { push: true, admin: false },
      },
      graphQl: {
        repository: { pullRequest: { reviewDecision: 'APPROVED' } },
        viewer: { login: 'octocat' },
      },
      viewer: { login: 'octocat' },
    });
    expect(dto.title).toBe('Fix the flux capacitor');
    expect(dto.state).toBe('open');
    expect(dto.draft).toBe(false);
    expect(dto.reviewDecision).toBe('APPROVED');
    expect(dto.autoMerge).toEqual({ method: 'squash' });
    expect(dto.isCrossRepo).toBe(false);
    expect(dto.headRepoFullName).toBe('kilo/flux');
    expect(dto.repo.viewerCanPush).toBe(true);
    expect(dto.repo.viewerCanAdmin).toBe(false);
    expect(dto.repo.viewerLogin).toBe('octocat');
  });

  it('maps merged PR to "merged" state regardless of GitHub state', () => {
    const dto = buildOverviewDto({
      pr: { ...basePr, merged: true, state: 'closed' },
      repo: {},
      graphQl: null,
      viewer: null,
    });
    expect(dto.state).toBe('merged');
  });

  it('flags cross-repo PRs when head and base differ', () => {
    const dto = buildOverviewDto({
      pr: {
        ...basePr,
        head: { ref: 'feature/fix', sha: 'abc123', repo: { full_name: 'octocat/flux' } },
      },
      repo: {},
      graphQl: null,
      viewer: null,
    });
    expect(dto.isCrossRepo).toBe(true);
    expect(dto.headRepoFullName).toBe('octocat/flux');
  });

  it('handles missing author and reviewDecision', () => {
    const dto = buildOverviewDto({
      pr: { ...basePr, user: null },
      repo: {},
      graphQl: { repository: { pullRequest: null }, viewer: null },
      viewer: null,
    });
    expect(dto.author).toBeNull();
    expect(dto.reviewDecision).toBeNull();
    expect(dto.repo.viewerLogin).toBeNull();
  });

  it('maps labels, assignees, timestamps, merged-by and the comment count from REST', () => {
    const dto = buildOverviewDto({
      pr: {
        ...basePr,
        merged: true,
        labels: [
          { name: 'bug', color: 'd73a4a' },
          { name: 'no-color', color: null },
          { name: null, color: 'ffffff' },
        ],
        assignees: [{ login: 'octocat', avatar_url: 'https://avatars.example/octocat' }, null],
        closed_at: '2026-03-03T10:00:00Z',
        merged_at: '2026-03-03T10:00:00Z',
        merged_by: { login: 'hubot', avatar_url: 'https://avatars.example/hubot' },
        comments: 4,
        review_comments: 7,
      },
      repo: {},
      graphQl: { repository: { pullRequest: { reviewDecision: null } }, viewer: null },
      viewer: null,
    });
    // A label without a name is dropped; a null color falls back to empty.
    expect(dto.labels).toEqual([
      { name: 'bug', color: 'd73a4a' },
      { name: 'no-color', color: '' },
    ]);
    expect(dto.assignees).toEqual([
      { login: 'octocat', avatarUrl: 'https://avatars.example/octocat' },
    ]);
    expect(dto.createdAt).toBe('2026-03-01T12:00:00Z');
    expect(dto.updatedAt).toBe('2026-03-02T09:30:00Z');
    expect(dto.closedAt).toBe('2026-03-03T10:00:00Z');
    expect(dto.mergedAt).toBe('2026-03-03T10:00:00Z');
    expect(dto.mergedBy).toEqual({ login: 'hubot', avatarUrl: 'https://avatars.example/hubot' });
    expect(dto.commentCount).toBe(11);
  });

  it('defaults every REST-sourced sidebar field when GitHub omits it', () => {
    const dto = buildOverviewDto({
      pr: basePr,
      repo: {},
      graphQl: null,
      viewer: null,
    });
    expect(dto.labels).toEqual([]);
    expect(dto.assignees).toEqual([]);
    expect(dto.closedAt).toBeNull();
    expect(dto.mergedAt).toBeNull();
    expect(dto.mergedBy).toBeNull();
    expect(dto.commentCount).toBe(0);
    // A degraded GraphQL leg must not blank the overview.
    expect(dto.reviewers).toEqual([]);
    expect(dto.linkedIssues).toEqual([]);
  });

  it('lists submitted reviewers first and requested-only reviewers as PENDING', () => {
    const dto = buildOverviewDto({
      pr: basePr,
      repo: {},
      graphQl: {
        repository: {
          pullRequest: {
            reviewDecision: 'CHANGES_REQUESTED',
            latestReviews: {
              nodes: [
                { state: 'APPROVED', author: { login: 'ada', avatarUrl: 'https://a.example/ada' } },
                { state: 'CHANGES_REQUESTED', author: { login: 'grace', avatarUrl: null } },
                // An unknown state and a null author are both skipped.
                { state: 'SOMETHING_NEW', author: { login: 'linus', avatarUrl: null } },
                { state: 'COMMENTED', author: null },
                null,
              ],
            },
            reviewRequests: {
              nodes: [
                { requestedReviewer: { login: 'ken', avatarUrl: null } },
                // Already reviewed — keeps the submitted verdict, no PENDING row.
                { requestedReviewer: { login: 'ada', avatarUrl: 'https://a.example/ada' } },
                // A requested TEAM resolves to null and is dropped.
                { requestedReviewer: null },
              ],
            },
          },
        },
        viewer: { login: 'octocat' },
      },
      viewer: { login: 'octocat' },
    });
    expect(dto.reviewers).toEqual([
      { login: 'ada', avatarUrl: 'https://a.example/ada', state: 'APPROVED' },
      { login: 'grace', avatarUrl: null, state: 'CHANGES_REQUESTED' },
      { login: 'ken', avatarUrl: null, state: 'PENDING' },
    ]);
  });

  it('maps every exported reviewer state and rejects unrecognized values in both schema and mapper', () => {
    const dto = buildOverviewDto({
      pr: basePr,
      repo: {},
      graphQl: {
        repository: {
          pullRequest: {
            reviewDecision: null,
            latestReviews: {
              nodes: GITHUB_PR_REVIEW_REVIEWER_STATES.map((state, index) => ({
                state,
                author: { login: `reviewer-${index}`, avatarUrl: null },
              })),
            },
          },
        },
        viewer: null,
      },
      viewer: null,
    });
    expect(dto.reviewers.map(reviewer => reviewer.state)).toEqual([
      ...GITHUB_PR_REVIEW_REVIEWER_STATES,
    ]);
    for (const state of GITHUB_PR_REVIEW_REVIEWER_STATES) {
      expect(GitHubPrReviewReviewerStateSchema.safeParse(state).success).toBe(true);
    }
    expect(GitHubPrReviewReviewerStateSchema.safeParse('UNRECOGNIZED').success).toBe(false);
    for (const state of GITHUB_PR_REVIEW_OVERVIEW_STATES) {
      expect(GitHubPrReviewOverviewStateSchema.safeParse(state).success).toBe(true);
    }
  });

  it('normalizes every exported review decision and returns null for unrecognized or empty input', () => {
    for (const reviewDecision of GITHUB_PR_REVIEW_REVIEW_DECISIONS) {
      expect(GitHubPrReviewReviewDecisionSchema.safeParse(reviewDecision).success).toBe(true);
      const dto = buildOverviewDto({
        pr: basePr,
        repo: {},
        graphQl: {
          repository: { pullRequest: { reviewDecision } },
          viewer: null,
        },
        viewer: null,
      });
      expect(dto.reviewDecision).toBe(reviewDecision);
    }
    for (const reviewDecision of ['UNRECOGNIZED', '', null]) {
      const dto = buildOverviewDto({
        pr: basePr,
        repo: {},
        graphQl: {
          repository: { pullRequest: { reviewDecision } },
          viewer: null,
        },
        viewer: null,
      });
      expect(dto.reviewDecision).toBeNull();
    }
  });

  it('maps the issues the PR closes', () => {
    const dto = buildOverviewDto({
      pr: basePr,
      repo: {},
      graphQl: {
        repository: {
          pullRequest: {
            reviewDecision: null,
            closingIssuesReferences: {
              nodes: [
                {
                  number: 42,
                  title: 'Flux capacitor leaks',
                  url: 'https://github.com/kilo/flux/issues/42',
                  closed: false,
                },
                null,
              ],
            },
          },
        },
        viewer: null,
      },
      viewer: null,
    });
    expect(dto.linkedIssues).toEqual([
      {
        number: 42,
        title: 'Flux capacitor leaks',
        url: 'https://github.com/kilo/flux/issues/42',
        closed: false,
      },
    ]);
  });
});

describe('buildChecksResult', () => {
  it('merges check runs and dedupes commit statuses to the latest per context', () => {
    const result = buildChecksResult({
      checkRuns: [
        {
          name: 'ci',
          status: 'completed',
          conclusion: 'success',
          details_url: 'https://example.com/a',
          app: { name: 'GitHub Actions' },
        },
      ],
      commitStatuses: [
        {
          context: 'codecov',
          state: 'success',
          target_url: 'https://codecov.example/r1',
          updated_at: '2026-01-01T00:00:00Z',
        },
        {
          context: 'codecov',
          state: 'failure',
          target_url: 'https://codecov.example/r2',
          updated_at: '2026-01-02T00:00:00Z',
        },
        { context: 'lint', state: 'success', target_url: null, updated_at: null },
      ],
    });
    expect(result.checkRuns).toHaveLength(3);
    const codecov = result.checkRuns.find(c => c.name === 'codecov');
    expect(codecov?.conclusion).toBe('failure');
    expect(codecov?.detailsUrl).toBe('https://codecov.example/r2');
    expect(result.rollup.total).toBe(3);
    expect(result.rollup.success).toBe(2);
    expect(result.rollup.failure).toBe(1);
  });

  it('counts pending commit statuses and in-progress/null check runs in the pending bucket', () => {
    const result = buildChecksResult({
      checkRuns: [
        { name: 'build', status: 'in_progress', conclusion: null },
        { name: 'lint', status: 'completed', conclusion: null },
        { name: 'test', status: 'completed', conclusion: 'success' },
      ],
      commitStatuses: [
        { context: 'deploy', state: 'pending', target_url: null, updated_at: null },
        { context: 'coverage', state: 'success', target_url: null, updated_at: null },
      ],
    });
    // 3 check runs + 2 statuses = 5, and every one lands in exactly one bucket.
    expect(result.rollup.total).toBe(5);
    expect(result.rollup.success).toBe(2); // test + coverage
    expect(result.rollup.failure).toBe(0);
    expect(result.rollup.skipped).toBe(0);
    // build(in_progress) + lint(completed/null) + deploy(pending) = 3
    expect(result.rollup.pending).toBe(3);
    expect(
      result.rollup.success + result.rollup.failure + result.rollup.pending + result.rollup.skipped
    ).toBe(result.rollup.total);
  });

  it('buckets every completed conclusion once, including cancelled as failure', () => {
    const result = buildChecksResult({
      checkRuns: [
        { name: 'passed', status: 'completed', conclusion: 'success' },
        { name: 'cancelled', status: 'completed', conclusion: 'cancelled' },
        { name: 'stale', status: 'completed', conclusion: 'stale' },
        { name: 'skipped', status: 'completed', conclusion: 'skipped' },
        { name: 'neutral', status: 'completed', conclusion: 'neutral' },
        { name: 'unmapped', status: 'completed', conclusion: 'something-else' },
        { name: 'no-conclusion', status: 'completed', conclusion: null },
        { name: 'running', status: 'in_progress', conclusion: null },
      ],
      commitStatuses: [],
    });
    expect(result.rollup).toEqual({
      total: 8,
      success: 1,
      failure: 2,
      pending: 3,
      skipped: 2,
    });
    expect(
      result.rollup.success + result.rollup.failure + result.rollup.pending + result.rollup.skipped
    ).toBe(result.rollup.total);
  });

  it('carries the partial flag only when the caller read less than the ref has', () => {
    const args = {
      checkRuns: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
      commitStatuses: [],
    };

    // A complete listing keeps the shape it has always had: no key at all.
    expect(buildChecksResult(args)).toEqual({
      checkRuns: [
        {
          name: 'ci',
          status: 'completed',
          conclusion: 'success',
          detailsUrl: null,
          appName: null,
        },
      ],
      rollup: { total: 1, success: 1, failure: 0, pending: 0, skipped: 0 },
    });
    expect(Object.hasOwn(buildChecksResult(args), 'truncated')).toBe(false);
    expect(buildChecksResult({ ...args, truncated: false })).not.toHaveProperty('truncated');
    expect(buildChecksResult({ ...args, truncated: true }).truncated).toBe(true);
  });
});

describe('buildFilesPage', () => {
  const makeFile = (i: number) => ({
    filename: `src/file${i}.ts`,
    status: 'modified',
    additions: 1,
    deletions: 0,
  });

  it('returns nextCursor null on a short page even when below the cap', () => {
    const result = buildFilesPage({ page: 1, perPage: 50, rawFiles: [makeFile(0), makeFile(1)] });
    expect(result.files).toHaveLength(2);
    expect(result.nextCursor).toBeNull();
  });

  it('returns nextCursor on a full page below the cap', () => {
    const raw = Array.from({ length: 50 }, (_, i) => makeFile(i));
    const result = buildFilesPage({ page: 1, perPage: 50, rawFiles: raw });
    expect(result.nextCursor).toBe(2);
  });

  it('follows a short page that carries a Link: rel="next"', () => {
    // A page can be shorter than the requested size and still have more pages;
    // the client's partial-load row ("1 of 5 files loaded") only exists because
    // of this case.
    const result = buildFilesPage({
      page: 1,
      perPage: 50,
      rawFiles: [makeFile(0)],
      linkHasNext: true,
    });
    expect(result.files).toHaveLength(1);
    expect(result.nextCursor).toBe(2);
  });

  it('stops on a full page that carries no Link: rel="next"', () => {
    const raw = Array.from({ length: 50 }, (_, i) => makeFile(i));
    const result = buildFilesPage({ page: 1, perPage: 50, rawFiles: raw, linkHasNext: false });
    expect(result.nextCursor).toBeNull();
  });

  it('still stops at the page cap when the Link header says there is a next page', () => {
    const result = buildFilesPage({
      page: FILES_MAX_PAGES,
      perPage: 50,
      rawFiles: [makeFile(0)],
      linkHasNext: true,
    });
    expect(result.nextCursor).toBeNull();
  });

  it('clamps to FILES_MAX_PAGES and returns null nextCursor at the cap', () => {
    const raw = Array.from({ length: 50 }, (_, i) => makeFile(i));
    const result = buildFilesPage({ page: FILES_MAX_PAGES, perPage: 50, rawFiles: raw });
    expect(result.nextCursor).toBeNull();
  });

  it('returns nextCursor at page 59 when full', () => {
    const raw = Array.from({ length: 50 }, (_, i) => makeFile(i));
    const result = buildFilesPage({ page: 59, perPage: 50, rawFiles: raw });
    expect(result.nextCursor).toBe(60);
  });

  it('returns nextCursor at page 60 when full (cap reached → null)', () => {
    const raw = Array.from({ length: 50 }, (_, i) => makeFile(i));
    const result = buildFilesPage({ page: 60, perPage: 50, rawFiles: raw });
    expect(result.nextCursor).toBeNull();
  });

  it('flags patchMissing when GitHub omits the patch', () => {
    const result = buildFilesPage({
      page: 1,
      perPage: 50,
      rawFiles: [{ filename: 'big.bin', status: 'modified', additions: 0, deletions: 0 }],
    });
    expect(result.files[0]?.patchMissing).toBe(true);
    expect(result.files[0]?.patch).toBeNull();
  });

  it('preserves previousPath on renames', () => {
    const result = buildFilesPage({
      page: 1,
      perPage: 50,
      rawFiles: [
        {
          filename: 'new.ts',
          previous_filename: 'old.ts',
          status: 'renamed',
          additions: 1,
          deletions: 1,
        },
      ],
    });
    expect(result.files[0]?.previousPath).toBe('old.ts');
  });
});

describe('sliceFileLines', () => {
  const content = 'a\nb\nc\nd\ne';

  it('returns the requested slice and totalLines', () => {
    const result = sliceFileLines({ rawContent: content, startLine: 2, endLine: 4 });
    expect(result.lines).toEqual(['b', 'c', 'd']);
    expect(result.totalLines).toBe(5);
  });

  it('caps the returned slice at 500 lines', () => {
    const huge = Array.from({ length: 1000 }, (_, i) => `line${i}`).join('\n');
    const result = sliceFileLines({ rawContent: huge, startLine: 1, endLine: 10_000 });
    expect(result.lines).toHaveLength(500);
  });

  it('reads a trailing newline as a final empty line', () => {
    const result = sliceFileLines({ rawContent: 'a\nb\n', startLine: 1, endLine: 10 });
    expect(result.lines).toEqual(['a', 'b', '']);
    expect(result.totalLines).toBe(3);
  });

  it('drops the carriage return of a CRLF ending', () => {
    const result = sliceFileLines({ rawContent: 'a\r\nb\r\nc', startLine: 2, endLine: 3 });
    expect(result.lines).toEqual(['b', 'c']);
    expect(result.totalLines).toBe(3);
  });

  it('keeps a bare trailing carriage return as file content', () => {
    const result = sliceFileLines({ rawContent: 'a\r', startLine: 1, endLine: 1 });
    expect(result.lines).toEqual(['a\r']);
    expect(result.totalLines).toBe(1);
  });

  it('reads empty content as one empty line', () => {
    expect(sliceFileLines({ rawContent: '', startLine: 1, endLine: 5 })).toEqual({
      lines: [''],
      totalLines: 1,
    });
  });

  it('matches the slice of a fully split body for arbitrary content and windows', () => {
    // Deterministic generator: the window scan must agree with the full split
    // for every combination of CRLF endings, empty lines, and window bounds.
    let seed = 20261022;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pieces = ['', 'a', 'bb', 'x\r', 'line', '\r', 'tail\r'];
    for (let round = 0; round < 500; round += 1) {
      const lineCount = Math.floor(random() * 20);
      const body = Array.from(
        { length: lineCount },
        () => pieces[Math.floor(random() * pieces.length)]
      ).join(random() < 0.3 ? '\r\n' : '\n');
      const rawContent = random() < 0.4 ? `${body}\n` : body;
      const startLine = 1 + Math.floor(random() * 25);
      const endLine = startLine + Math.floor(random() * 1200);
      const result = sliceFileLines({ rawContent, startLine, endLine });
      const all = rawContent.split(/\r?\n/);
      expect(result.totalLines).toBe(all.length);
      expect(result.lines).toEqual(
        all.slice(startLine - 1, Math.min(endLine, startLine + FILE_LINES_MAX - 1))
      );
    }
  });
});

describe('GitHubPrReviewReviewThreadSchema diffSide contract', () => {
  const baseThread = {
    threadId: 'thread-1',
    isResolved: false,
    isOutdated: false,
    subjectType: 'LINE',
    path: 'src/file.ts',
    line: 1,
    startLine: null,
    originalLine: null,
    originalStartLine: null,
    diffHunk: null,
    comments: [],
  };

  it.each(REVIEW_SIDES)('accepts canonical diff side %s', side => {
    expect(
      GitHubPrReviewReviewThreadSchema.safeParse({ ...baseThread, diffSide: side }).success
    ).toBe(true);
  });

  it('rejects non-canonical diff side values', () => {
    expect(
      GitHubPrReviewReviewThreadSchema.safeParse({ ...baseThread, diffSide: 'right' }).success
    ).toBe(false);
    expect(
      GitHubPrReviewReviewThreadSchema.safeParse({ ...baseThread, diffSide: null }).success
    ).toBe(true);
  });
});

describe('buildReviewThreadsResult', () => {
  it('maps a thread with file-level subject and null line', () => {
    const result = buildReviewThreadsResult({
      page: 1,
      hasNextPage: false,
      endCursor: null,
      conversation: [],
      threads: [
        {
          id: 'thread-1',
          isResolved: false,
          isOutdated: false,
          subjectType: 'FILE',
          path: 'src/file.ts',
          diffSide: 'RIGHT',
          comments: [
            {
              databaseId: 42,
              id: 'comment-node-1',
              author: { login: 'octocat', avatarUrl: 'https://avatars.example/octocat' },
              body: 'LGTM',
              createdAt: '2026-01-01T00:00:00Z',
              reactions: [{ content: '+1', count: 2, viewerHasReacted: false }],
            },
          ],
        },
      ],
    });
    expect(result.threads[0]?.subjectType).toBe('FILE');
    expect(result.threads[0]?.line).toBeNull();
    expect(result.threads[0]?.path).toBe('src/file.ts');
    expect(result.threads[0]?.diffSide).toBe('RIGHT');
    expect(result.threads[0]?.comments[0]?.reactions[0]?.count).toBe(2);
    expect(result.conversation).toEqual([]);
    expect(result.nextCursor).toBeNull();
  });

  it('maps an outdated thread anchored by originalLine/originalStartLine', () => {
    const result = buildReviewThreadsResult({
      page: 1,
      hasNextPage: false,
      endCursor: null,
      conversation: [],
      threads: [
        {
          id: 'thread-2',
          isResolved: true,
          isOutdated: true,
          subjectType: 'LINE',
          path: 'src/old.ts',
          line: 10,
          startLine: 9,
          originalLine: 20,
          originalStartLine: 19,
          diffSide: 'LEFT',
          comments: [],
        },
      ],
    });
    expect(result.threads[0]?.isOutdated).toBe(true);
    expect(result.threads[0]?.originalLine).toBe(20);
    expect(result.threads[0]?.originalStartLine).toBe(19);
    expect(result.threads[0]?.diffSide).toBe('LEFT');
  });

  it('tolerates deleted-author comments (author = null)', () => {
    const result = buildReviewThreadsResult({
      page: 1,
      hasNextPage: false,
      endCursor: null,
      conversation: [],
      threads: [
        {
          id: 'thread-3',
          isResolved: false,
          isOutdated: false,
          comments: [
            {
              databaseId: 7,
              id: 'comment-node-7',
              author: null,
              body: 'comment from deleted user',
              createdAt: '2026-01-01T00:00:00Z',
              reactions: [],
            },
          ],
        },
      ],
    });
    expect(result.threads[0]?.comments[0]?.author).toBeNull();
  });

  it('exposes nextCursor when GitHub reports hasNextPage and an endCursor', () => {
    const result = buildReviewThreadsResult({
      page: 1,
      hasNextPage: true,
      endCursor: 'Y3Vyc29yOnYyOpHOAAAAAA==',
      conversation: [],
      threads: [],
    });
    expect(result.nextCursor).toBe('Y3Vyc29yOnYyOpHOAAAAAA==');
  });

  it('folds a multi-page comment list into a single complete thread', () => {
    // Mapper is invoked per-thread with the already-aggregated comment list;
    // the procedure is responsible for the per-thread paginated fetch.
    const result = buildReviewThreadsResult({
      page: 1,
      hasNextPage: false,
      endCursor: null,
      conversation: [],
      threads: [
        {
          id: 'thread-4',
          isResolved: false,
          isOutdated: false,
          comments: Array.from({ length: 120 }, (_, i) => ({
            databaseId: 1000 + i,
            id: `c-${i}`,
            author: null,
            body: `comment ${i}`,
            createdAt: '2026-01-01T00:00:00Z',
            reactions: [],
          })),
        },
      ],
    });
    expect(result.threads[0]?.comments).toHaveLength(120);
  });

  it('maps diffHunk through; empty string and absent become null', () => {
    const withHunk = buildReviewThreadsResult({
      page: 1,
      hasNextPage: false,
      endCursor: null,
      conversation: [],
      threads: [
        {
          id: 'thread-hunk',
          isResolved: false,
          isOutdated: false,
          diffHunk: '@@ -1,3 +1,4 @@\n line',
          comments: [],
        },
      ],
    });
    expect(withHunk.threads[0]?.diffHunk).toBe('@@ -1,3 +1,4 @@\n line');

    const emptyHunk = buildReviewThreadsResult({
      page: 1,
      hasNextPage: false,
      endCursor: null,
      conversation: [],
      threads: [
        {
          id: 'thread-empty-hunk',
          isResolved: false,
          isOutdated: false,
          diffHunk: '',
          comments: [],
        },
      ],
    });
    expect(emptyHunk.threads[0]?.diffHunk).toBeNull();

    const absentHunk = buildReviewThreadsResult({
      page: 1,
      hasNextPage: false,
      endCursor: null,
      conversation: [],
      threads: [
        {
          id: 'thread-no-hunk',
          isResolved: false,
          isOutdated: false,
          comments: [],
        },
      ],
    });
    expect(absentHunk.threads[0]?.diffHunk).toBeNull();
  });

  it('maps conversation comments through the same DTO shape as thread comments', () => {
    const result = buildReviewThreadsResult({
      page: 1,
      hasNextPage: false,
      endCursor: null,
      threads: [],
      conversation: [
        {
          databaseId: 99,
          id: 'IC_99',
          author: { login: 'alice', avatarUrl: 'https://avatars.example/alice' },
          body: 'top-level note',
          createdAt: '2026-02-01T00:00:00Z',
          reactions: [{ content: 'HEART', count: 1, viewerHasReacted: true }],
        },
      ],
    });
    expect(result.conversation).toEqual([
      {
        commentId: 99,
        nodeId: 'IC_99',
        author: { login: 'alice', avatarUrl: 'https://avatars.example/alice' },
        bodyMarkdown: 'top-level note',
        createdAt: '2026-02-01T00:00:00Z',
        reactions: [{ content: 'HEART', count: 1, viewerHasReacted: true }],
      },
    ]);
  });

  it('carries conversationTruncated onto truncated only when true', () => {
    const args = {
      page: 1,
      hasNextPage: false,
      endCursor: null,
      threads: [],
      conversation: [],
    };

    const truncated = buildReviewThreadsResult({ ...args, conversationTruncated: true });
    expect(truncated.truncated).toBe(true);
    expect(truncated).not.toHaveProperty('threadCommentsTruncated');

    // A complete listing keeps the shape it has always had: no key at all.
    expect(Object.hasOwn(buildReviewThreadsResult(args), 'truncated')).toBe(false);
    expect(buildReviewThreadsResult({ ...args, conversationTruncated: false })).not.toHaveProperty(
      'truncated'
    );
  });

  it('carries threadCommentsTruncated separately from the conversation truncated flag', () => {
    const args = {
      page: 1,
      hasNextPage: false,
      endCursor: null,
      threads: [],
      conversation: [],
    };

    const truncated = buildReviewThreadsResult({ ...args, threadCommentsTruncated: true });
    expect(truncated.threadCommentsTruncated).toBe(true);
    // A cut review thread must not report the conversation as truncated.
    expect(truncated).not.toHaveProperty('truncated');

    const complete = buildReviewThreadsResult({ ...args, threadCommentsTruncated: false });
    expect(complete).not.toHaveProperty('threadCommentsTruncated');
    expect(complete).not.toHaveProperty('truncated');
  });

  it('carries threadsTruncated separately from comment and conversation truncation', () => {
    const args = {
      page: 1,
      hasNextPage: false,
      endCursor: null,
      threads: [],
      conversation: [],
    };

    const truncated = buildReviewThreadsResult({ ...args, threadsTruncated: true });
    expect(truncated.threadsTruncated).toBe(true);
    expect(truncated).not.toHaveProperty('threadCommentsTruncated');
    expect(truncated).not.toHaveProperty('truncated');

    const complete = buildReviewThreadsResult({ ...args, threadsTruncated: false });
    expect(complete).not.toHaveProperty('threadsTruncated');
  });
});
