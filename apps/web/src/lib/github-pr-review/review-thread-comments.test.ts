/**
 * @jest-environment node
 */
import {
  CONVERSATION_COMMENTS_QUERY_FOR_TEST,
  fetchAllThreadComments,
  REVIEW_THREAD_COMMENTS_FOLLOWUP_QUERY_FOR_TEST,
} from '@/routers/github-pr-review-router';
import {
  REVIEW_THREAD_COMMENTS_MAX_PAGES,
  REVIEW_THREADS_MAX_BYTES,
} from '@/lib/github-pr-review/dtos';

function commentNode(
  id: number,
  reactionGroups?: Array<{
    content: string;
    viewerHasReacted: boolean;
    reactors: { totalCount: number };
  }>
) {
  return {
    databaseId: id,
    id: `node_${id}`,
    body: `comment ${id}`,
    createdAt: '2024-01-01T00:00:00Z',
    author: { login: 'octocat', avatarUrl: 'https://x/y.png' },
    // Live GitHub shape: unpaginated reactionGroups list (all group types).
    reactionGroups: reactionGroups ?? [
      {
        content: 'THUMBS_UP',
        viewerHasReacted: false,
        reactors: { totalCount: 0 },
      },
      {
        content: 'THUMBS_DOWN',
        viewerHasReacted: false,
        reactors: { totalCount: 0 },
      },
      {
        content: 'LAUGH',
        viewerHasReacted: false,
        reactors: { totalCount: 0 },
      },
      {
        content: 'HOORAY',
        viewerHasReacted: false,
        reactors: { totalCount: 0 },
      },
      {
        content: 'CONFUSED',
        viewerHasReacted: false,
        reactors: { totalCount: 0 },
      },
      {
        content: 'HEART',
        viewerHasReacted: false,
        reactors: { totalCount: 0 },
      },
      {
        content: 'ROCKET',
        viewerHasReacted: false,
        reactors: { totalCount: 0 },
      },
      { content: 'EYES', viewerHasReacted: false, reactors: { totalCount: 0 } },
    ],
  };
}

describe('fetchAllThreadComments', () => {
  it('follows the comment cursor until hasNextPage is false and uses only valid variables', async () => {
    const request = jest
      .fn()
      // page 2
      .mockResolvedValueOnce({
        data: {
          data: {
            node: {
              comments: {
                pageInfo: { hasNextPage: true, endCursor: 'c2' },
                nodes: [commentNode(2)],
              },
            },
          },
        },
      })
      // page 3 (final)
      .mockResolvedValueOnce({
        data: {
          data: {
            node: {
              comments: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [commentNode(3)],
              },
            },
          },
        },
      });

    const octokit = { request } as never;

    const { comments, truncated } = await fetchAllThreadComments({
      octokit,
      threadId: 'thread_1',
      initialConnection: {
        pageInfo: { hasNextPage: true, endCursor: 'c1' },
        nodes: [commentNode(1)],
      },
    });

    // All three pages aggregated to completion — no silent truncation.
    expect(truncated).toBe(false);
    expect(comments.map(c => c.databaseId)).toEqual([1, 2, 3]);
    // Zero-count reactionGroups are dropped; DTO reactions stay empty.
    expect(comments.map(c => c.reactions)).toEqual([[], [], []]);
    expect(request).toHaveBeenCalledTimes(2);

    // GraphQL variables must be nested under `variables` (GitHub — and a
    // faithful mock — ignore top-level params), and the follow-up query must
    // reference only $threadId/$first/$after (no unused $owner/$name/$number).
    const [, firstArgs] = request.mock.calls[0] as [string, Record<string, unknown>];
    expect(firstArgs.query).toBe(REVIEW_THREAD_COMMENTS_FOLLOWUP_QUERY_FOR_TEST);
    expect(firstArgs).toEqual({
      query: REVIEW_THREAD_COMMENTS_FOLLOWUP_QUERY_FOR_TEST,
      variables: { threadId: 'thread_1', first: 50, after: 'c1' },
    });
    expect(REVIEW_THREAD_COMMENTS_FOLLOWUP_QUERY_FOR_TEST).not.toMatch(/\$owner|\$name|\$number/);

    const [, secondArgs] = request.mock.calls[1] as [
      string,
      { variables: Record<string, unknown> },
    ];
    expect(secondArgs.variables.after).toBe('c2');
  });

  // Production GraphQL contract for top-level PR conversation comments.
  // `reactors` is a connection; GitHub rejects the query without first/last.
  // The local stub harness cannot catch a bare `reactors` regression.
  it('locks CONVERSATION_COMMENTS_QUERY load-bearing selection shape', () => {
    expect(CONVERSATION_COMMENTS_QUERY_FOR_TEST).toMatch(/query\s+PrReviewConversationComments\b/);
    // Operation must select PR conversation comments (not review threads).
    expect(CONVERSATION_COMMENTS_QUERY_FOR_TEST).toMatch(
      /pullRequest\s*\([^)]*\)\s*\{\s*comments\s*\(/
    );
    expect(CONVERSATION_COMMENTS_QUERY_FOR_TEST).toContain('reactors(first: 0)');
    // Bare `reactors {` is invalid GraphQL against GitHub (connection needs first/last).
    expect(CONVERSATION_COMMENTS_QUERY_FOR_TEST).not.toMatch(/reactors\s*\{/);
  });

  it('caps follow-up pages at REVIEW_THREAD_COMMENTS_MAX_PAGES total pages and marks truncated', async () => {
    const request = jest.fn(async () => ({
      data: {
        data: {
          node: {
            comments: {
              pageInfo: { hasNextPage: true, endCursor: 'next' },
              nodes: [commentNode(99)],
            },
          },
        },
      },
    }));
    const octokit = { request } as never;

    const { comments, truncated } = await fetchAllThreadComments({
      octokit,
      threadId: 'thread_1',
      initialConnection: {
        pageInfo: { hasNextPage: true, endCursor: 'c1' },
        nodes: [commentNode(1)],
      },
    });

    // The initial inline page counts as page 1, so at most MAX_PAGES - 1
    // follow-up requests are issued even when GitHub keeps reporting more.
    expect(request).toHaveBeenCalledTimes(REVIEW_THREAD_COMMENTS_MAX_PAGES - 1);
    expect(comments).toHaveLength(REVIEW_THREAD_COMMENTS_MAX_PAGES);
    expect(truncated).toBe(true);
  });

  it('stops on the shared byte budget and marks the result truncated', async () => {
    const request = jest.fn();
    const octokit = { request } as never;

    const { comments, truncated } = await fetchAllThreadComments({
      octokit,
      threadId: 'thread_1',
      initialConnection: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            ...commentNode(1),
            body: 'x'.repeat(REVIEW_THREADS_MAX_BYTES),
          },
        ],
      },
    });

    expect(comments).toEqual([]);
    expect(truncated).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });

  it('latches budget exhaustion so later calls append nothing and fetch no follow-up pages', async () => {
    const request = jest.fn();
    const octokit = { request } as never;
    const budget = { remainingBytes: 1000 };

    const first = await fetchAllThreadComments({
      octokit,
      threadId: 'thread_1',
      initialConnection: {
        pageInfo: { hasNextPage: true, endCursor: 'c1' },
        nodes: [{ ...commentNode(1), body: 'x'.repeat(2000) }],
      },
      budget,
    });
    expect(first).toEqual({ comments: [], truncated: true });
    expect(budget.remainingBytes).toBe(0);

    const second = await fetchAllThreadComments({
      octokit,
      threadId: 'thread_2',
      initialConnection: {
        pageInfo: { hasNextPage: true, endCursor: 'c1' },
        nodes: [commentNode(2)],
      },
      budget,
    });
    expect(second).toEqual({ comments: [], truncated: true });
    expect(request).not.toHaveBeenCalled();
  });

  it('forwards the abort signal to each follow-up GraphQL request', async () => {
    const controller = new AbortController();
    const request = jest.fn(async () => ({
      data: {
        data: {
          node: {
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [commentNode(2)],
            },
          },
        },
      },
    }));
    const octokit = { request } as never;

    const { comments, truncated } = await fetchAllThreadComments({
      octokit,
      threadId: 'thread_1',
      initialConnection: {
        pageInfo: { hasNextPage: true, endCursor: 'c1' },
        nodes: [commentNode(1)],
      },
      signal: controller.signal,
    });

    expect(comments.map(c => c.databaseId)).toEqual([1, 2]);
    expect(truncated).toBe(false);
    const [, args] = request.mock.calls[0] as unknown as [
      string,
      { request?: { signal?: AbortSignal } },
    ];
    expect(args.request?.signal).toBe(controller.signal);
  });

  it('stops before a follow-up request when the signal is already aborted', async () => {
    const controller = new AbortController();
    const reason = new Error('stop');
    controller.abort(reason);
    const request = jest.fn();
    const octokit = { request } as never;

    await expect(
      fetchAllThreadComments({
        octokit,
        threadId: 'thread_1',
        initialConnection: {
          pageInfo: { hasNextPage: true, endCursor: 'c1' },
          nodes: [commentNode(1)],
        },
        signal: controller.signal,
      })
    ).rejects.toBe(reason);
    expect(request).not.toHaveBeenCalled();
  });

  it('keeps only reactionGroups with totalCount > 0 in the DTO shape', async () => {
    const { comments } = await fetchAllThreadComments({
      octokit: { request: jest.fn() } as never,
      threadId: 'thread_1',
      initialConnection: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          commentNode(1, [
            {
              content: 'THUMBS_UP',
              viewerHasReacted: true,
              reactors: { totalCount: 3 },
            },
            {
              content: 'THUMBS_DOWN',
              viewerHasReacted: false,
              reactors: { totalCount: 0 },
            },
            {
              content: 'LAUGH',
              viewerHasReacted: false,
              reactors: { totalCount: 0 },
            },
            {
              content: 'HOORAY',
              viewerHasReacted: false,
              reactors: { totalCount: 0 },
            },
            {
              content: 'CONFUSED',
              viewerHasReacted: false,
              reactors: { totalCount: 0 },
            },
            {
              content: 'HEART',
              viewerHasReacted: false,
              reactors: { totalCount: 1 },
            },
            {
              content: 'ROCKET',
              viewerHasReacted: false,
              reactors: { totalCount: 0 },
            },
            {
              content: 'EYES',
              viewerHasReacted: false,
              reactors: { totalCount: 0 },
            },
          ]),
        ],
      },
    });

    expect(comments[0]?.reactions).toEqual([
      { content: 'THUMBS_UP', count: 3, viewerHasReacted: true },
      { content: 'HEART', count: 1, viewerHasReacted: false },
    ]);
  });
});
