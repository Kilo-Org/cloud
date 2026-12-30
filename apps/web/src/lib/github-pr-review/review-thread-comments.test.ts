/**
 * @jest-environment node
 */
import {
  CONVERSATION_COMMENTS_QUERY_FOR_TEST,
  fetchAllThreadComments,
  fetchAllThreadsComments,
  REVIEW_THREAD_COMMENTS_FOLLOWUP_QUERY_FOR_TEST,
} from '@/routers/github-pr-review-router';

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
      variables: { threadId: 'thread_1', first: 100, after: 'c1' },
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

  it('caps follow-up pagination at REVIEW_THREAD_COMMENTS_MAX_PAGES total pages', async () => {
    const request = jest.fn().mockImplementation(async () => {
      const call = request.mock.calls.length;
      return {
        data: {
          data: {
            node: {
              comments: {
                pageInfo: {
                  hasNextPage: call < 20,
                  endCursor: `c${call + 1}`,
                },
                nodes: [commentNode(call)],
              },
            },
          },
        },
      };
    });

    const { comments, truncated } = await fetchAllThreadComments({
      octokit: { request } as never,
      threadId: 'thread_1',
      initialConnection: {
        pageInfo: { hasNextPage: true, endCursor: 'c0' },
        nodes: [commentNode(0)],
      },
    });

    // 1 initial page + at most 4 follow-up pages = 5 pages / 500 comments max.
    expect(request).toHaveBeenCalledTimes(4);
    expect(comments.map(c => c.databaseId)).toEqual([0, 1, 2, 3, 4]);
    // Hitting the cap while GitHub still reports another page must be visible.
    expect(truncated).toBe(true);
  });

  it('stops on a non-advancing cursor and on a null node', async () => {
    const stuckRequest = jest.fn().mockResolvedValue({
      data: {
        data: {
          node: {
            comments: {
              pageInfo: { hasNextPage: true, endCursor: 'c1' },
              nodes: [commentNode(2)],
            },
          },
        },
      },
    });
    const stuckResult = await fetchAllThreadComments({
      octokit: { request: stuckRequest } as never,
      threadId: 'thread_1',
      initialConnection: {
        pageInfo: { hasNextPage: true, endCursor: 'c1' },
        nodes: [commentNode(1)],
      },
    });
    expect(stuckRequest).toHaveBeenCalledTimes(1);
    expect(stuckResult.truncated).toBe(false);
    expect(stuckResult.comments.map(c => c.databaseId)).toEqual([1, 2]);

    const nullRequest = jest.fn().mockResolvedValue({
      data: { data: { node: null } },
    });
    const nullResult = await fetchAllThreadComments({
      octokit: { request: nullRequest } as never,
      threadId: 'thread_1',
      initialConnection: {
        pageInfo: { hasNextPage: true, endCursor: 'c1' },
        nodes: [commentNode(1)],
      },
    });
    expect(nullRequest).toHaveBeenCalledTimes(1);
    expect(nullResult.truncated).toBe(false);
    expect(nullResult.comments.map(c => c.databaseId)).toEqual([1]);
  });
});

describe('fetchAllThreadsComments', () => {
  function overflowThread(index: number) {
    return {
      id: `thread_${index}`,
      comments: {
        pageInfo: { hasNextPage: true, endCursor: `c_${index}` },
        nodes: [commentNode(index * 10)],
      },
    };
  }

  it('batches overflow threads into aliased GraphQL requests of at most 5 per request', async () => {
    const request = jest
      .fn()
      .mockImplementation(
        async (_path: string, body: { query: string; variables: Record<string, unknown> }) => {
          const data: Record<string, unknown> = {};
          const keys = Object.keys(body.variables).filter(key => key.startsWith('id'));
          for (const key of keys) {
            const index = key.slice(2);
            data[`t${index}`] = {
              comments: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [commentNode(100 + Number(index))],
              },
            };
          }
          return { data: { data } };
        }
      );

    const threads = Array.from({ length: 12 }, (_, index) => overflowThread(index));
    const { commentsByThread: results, truncated } = await fetchAllThreadsComments({
      octokit: { request } as never,
      threads,
    });

    // 12 overflow threads -> batches of 5, 5 and 2, not 12 requests.
    expect(request).toHaveBeenCalledTimes(3);
    expect(truncated).toBe(false);
    const firstQuery = (request.mock.calls[0] as [string, { query: string }])[1].query;
    const lastQuery = (request.mock.calls[2] as [string, { query: string }])[1].query;
    expect(firstQuery).toContain('PrReviewThreadCommentsBatch');
    expect(firstQuery).toContain('t4: node(id: $id4)');
    expect(firstQuery).not.toContain('t5: node');
    expect(lastQuery).toContain('t1: node(id: $id1)');
    expect(lastQuery).not.toContain('t2: node');
    expect(results).toHaveLength(12);
    results.forEach((comments, index) => {
      expect(comments).toHaveLength(2);
      expect(comments[0]?.databaseId).toBe(index * 10);
    });
  });

  it('uses the single-thread follow-up query for a one-thread overflow batch', async () => {
    const request = jest.fn().mockResolvedValue({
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
    });

    const { commentsByThread: results, truncated } = await fetchAllThreadsComments({
      octokit: { request } as never,
      threads: [overflowThread(0)],
    });

    expect(request).toHaveBeenCalledTimes(1);
    expect(truncated).toBe(false);
    const [, args] = request.mock.calls[0] as [
      string,
      { query: string; variables: Record<string, unknown> },
    ];
    expect(args.query).toBe(REVIEW_THREAD_COMMENTS_FOLLOWUP_QUERY_FOR_TEST);
    expect(args.variables).toEqual({ threadId: 'thread_0', first: 100, after: 'c_0' });
    expect(results[0]?.map(c => c.databaseId)).toEqual([0, 2]);
  });

  it('caps each overflow thread at 5 total pages even when GitHub reports more', async () => {
    const request = jest.fn().mockImplementation(async () => {
      const call = request.mock.calls.length;
      return {
        data: {
          data: {
            node: {
              comments: {
                pageInfo: { hasNextPage: true, endCursor: `c_0_${call}` },
                nodes: [commentNode(200 + call)],
              },
            },
          },
        },
      };
    });

    const { commentsByThread: results, truncated } = await fetchAllThreadsComments({
      octokit: { request } as never,
      threads: [overflowThread(0)],
    });

    expect(request).toHaveBeenCalledTimes(4);
    expect(results[0]).toHaveLength(5);
    // The thread still reported another page when the cap stopped the walk.
    expect(truncated).toBe(true);
  });

  it('drops comments past the cumulative byte budget and issues no follow-up requests', async () => {
    const request = jest.fn();
    const oversizedThread = {
      id: 'thread_overflow',
      comments: {
        pageInfo: { hasNextPage: true, endCursor: 'c_0' },
        nodes: [{ ...commentNode(1), body: 'x'.repeat(5_000) }],
      },
    };

    const { commentsByThread: results, truncated } = await fetchAllThreadsComments({
      octokit: { request } as never,
      threads: [oversizedThread],
      maxBytes: 1_000,
    });

    expect(request).not.toHaveBeenCalled();
    expect(truncated).toBe(true);
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual([]);
  });

  it('counts escaped text and complete reaction objects against the byte budget', async () => {
    const request = jest.fn();
    const escapedThread = {
      id: 'thread_escaped',
      comments: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            ...commentNode(1, [
              { content: 'THUMBS_UP', viewerHasReacted: true, reactors: { totalCount: 2 } },
              { content: 'THUMBS_DOWN', viewerHasReacted: false, reactors: { totalCount: 1 } },
              { content: 'HEART', viewerHasReacted: false, reactors: { totalCount: 3 } },
              { content: 'ROCKET', viewerHasReacted: true, reactors: { totalCount: 1 } },
            ]),
            body: '\n'.repeat(300),
          },
        ],
      },
    };

    const { commentsByThread: results, truncated } = await fetchAllThreadsComments({
      octokit: { request } as never,
      threads: [escapedThread],
      maxBytes: 800,
    });

    expect(request).not.toHaveBeenCalled();
    expect(truncated).toBe(true);
    expect(results[0]).toEqual([]);
  });

  it('drops a reaction-heavy comment when its serialized reactions exceed the budget', async () => {
    const request = jest.fn();
    const reactionThread = {
      id: 'thread_reactions',
      comments: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          commentNode(1, [
            { content: 'THUMBS_UP', viewerHasReacted: false, reactors: { totalCount: 1 } },
            { content: 'THUMBS_DOWN', viewerHasReacted: false, reactors: { totalCount: 1 } },
            { content: 'LAUGH', viewerHasReacted: false, reactors: { totalCount: 1 } },
            { content: 'HOORAY', viewerHasReacted: false, reactors: { totalCount: 1 } },
            { content: 'CONFUSED', viewerHasReacted: false, reactors: { totalCount: 1 } },
            { content: 'HEART', viewerHasReacted: false, reactors: { totalCount: 1 } },
            { content: 'ROCKET', viewerHasReacted: false, reactors: { totalCount: 1 } },
            { content: 'EYES', viewerHasReacted: false, reactors: { totalCount: 1 } },
          ]),
        ],
      },
    };

    const { commentsByThread: results, truncated } = await fetchAllThreadsComments({
      octokit: { request } as never,
      threads: [reactionThread],
      maxBytes: 550,
    });

    expect(request).not.toHaveBeenCalled();
    expect(truncated).toBe(true);
    expect(results[0]).toEqual([]);
  });

  it('enforces one cumulative budget across initial pages of multiple threads', async () => {
    const request = jest.fn();
    const bigComment = (id: number) => ({ ...commentNode(id), body: 'b'.repeat(600) });
    const threads = [0, 1, 2].map(index => ({
      id: `thread_${index}`,
      comments: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [bigComment(index)],
      },
    }));

    const { commentsByThread, truncated } = await fetchAllThreadsComments({
      octokit: { request } as never,
      threads,
      maxBytes: 1_500,
    });

    expect(request).not.toHaveBeenCalled();
    expect(truncated).toBe(true);
    expect(commentsByThread).toHaveLength(3);
    expect(commentsByThread[0]).toHaveLength(1);
    expect(commentsByThread[1]).toEqual([]);
    expect(commentsByThread[2]).toEqual([]);
  });

  it('stops follow-up batches mid-walk once the cumulative budget is exhausted', async () => {
    const request = jest.fn().mockImplementation(async (_path, body) => {
      const data: Record<string, unknown> = {};
      for (const key of Object.keys(body.variables)) {
        if (!key.startsWith('id')) continue;
        const index = key.slice(2);
        data[`t${index}`] = {
          comments: {
            pageInfo: { hasNextPage: true, endCursor: `c_${index}_more` },
            nodes: [{ ...commentNode(100 + Number(index)), body: 'y'.repeat(2_000) }],
          },
        };
      }
      return { data: { data } };
    });
    const threads = [0, 1, 2].map(index => ({
      id: `thread_${index}`,
      comments: {
        pageInfo: { hasNextPage: true, endCursor: `c_${index}` },
        nodes: [commentNode(index)],
      },
    }));

    const { commentsByThread, truncated } = await fetchAllThreadsComments({
      octokit: { request } as never,
      threads,
      maxBytes: 4_000,
    });

    expect(request).toHaveBeenCalledTimes(1);
    expect(truncated).toBe(true);
    expect(commentsByThread).toHaveLength(3);
    expect(commentsByThread[0]).toHaveLength(2);
    expect(commentsByThread[1]).toHaveLength(1);
    expect(commentsByThread[2]).toHaveLength(1);
  });

  it('forwards the AbortSignal to follow-ups and refuses an already-aborted walk', async () => {
    const controller = new AbortController();
    const request = jest.fn().mockResolvedValue({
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
    });

    await fetchAllThreadsComments({
      octokit: { request } as never,
      threads: [overflowThread(0)],
      signal: controller.signal,
    });

    const firstCall = request.mock.calls[0];
    if (!firstCall) throw new Error('expected the follow-up request to be issued');
    const firstArgs = firstCall[1] as { request?: { signal?: unknown } };
    expect(firstArgs.request?.signal).toBeInstanceOf(AbortSignal);

    const abortedRequest = jest.fn();
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      fetchAllThreadsComments({
        octokit: { request: abortedRequest } as never,
        threads: [overflowThread(0)],
        signal: aborted.signal,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(abortedRequest).not.toHaveBeenCalled();
  });

  describe('concurrent follow-up batches', () => {
    type Deferred<T> = {
      promise: Promise<T>;
      resolve: (value: T) => void;
      reject: (reason?: unknown) => void;
    };

    function deferred<T>(): Deferred<T> {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    async function flush(): Promise<void> {
      await new Promise(resolve => setImmediate(resolve));
    }

    function batchResponse(
      variables: Record<string, unknown>,
      nodesFor: (aliasIndex: number) => unknown[] = aliasIndex => [commentNode(100 + aliasIndex)]
    ) {
      const data: Record<string, unknown> = {};
      for (const key of Object.keys(variables)) {
        if (!key.startsWith('id')) continue;
        const index = Number(key.slice(2));
        data[`t${index}`] = {
          comments: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: nodesFor(index),
          },
        };
      }
      return { data: { data } };
    }

    it('overlaps at most three follow-up batches and launches replacements as they settle', async () => {
      const pending: Array<{
        body: {
          query: string;
          variables: Record<string, unknown>;
          request?: { signal?: AbortSignal };
        };
        d: Deferred<unknown>;
      }> = [];
      const request = jest.fn(
        (
          _path: string,
          body: {
            query: string;
            variables: Record<string, unknown>;
            request?: { signal?: AbortSignal };
          }
        ) => {
          const d = deferred<unknown>();
          pending.push({ body, d });
          return d.promise;
        }
      );
      const threads = Array.from({ length: 20 }, (_, index) => overflowThread(index));
      const resultPromise = fetchAllThreadsComments({
        octokit: { request } as never,
        threads,
      });

      expect(request).toHaveBeenCalledTimes(3);
      const first = pending[0];
      const second = pending[1];
      const third = pending[2];
      if (!first || !second || !third) throw new Error('expected three concurrent batches');
      first.d.resolve(batchResponse(first.body.variables));
      await flush();
      expect(request).toHaveBeenCalledTimes(4);
      expect(pending[3]).toBeDefined();

      for (let index = 1; index < pending.length; index += 1) {
        const entry = pending[index];
        if (!entry) continue;
        entry.d.resolve(batchResponse(entry.body.variables));
      }
      const result = await resultPromise;

      expect(request).toHaveBeenCalledTimes(4);
      expect(result.truncated).toBe(false);
      expect(result.commentsByThread).toHaveLength(20);
      result.commentsByThread.forEach((comments, index) => {
        expect(comments).toHaveLength(2);
        expect(comments[0]?.databaseId).toBe(index * 10);
      });
    });

    it('applies batches in original order when responses arrive in reverse order', async () => {
      const pending: Array<{
        body: { variables: Record<string, unknown> };
        d: Deferred<unknown>;
      }> = [];
      const request = jest.fn((_path: string, body: { variables: Record<string, unknown> }) => {
        const d = deferred<unknown>();
        pending.push({ body, d });
        return d.promise;
      });
      const threads = Array.from({ length: 6 }, (_, index) => overflowThread(index));
      const resultPromise = fetchAllThreadsComments({
        octokit: { request } as never,
        threads,
        maxBytes: 3_000,
      });

      expect(request).toHaveBeenCalledTimes(2);
      const second = pending[1];
      const first = pending[0];
      if (!first || !second) throw new Error('expected two batches');
      expect(second.body.variables.threadId).toBe('thread_5');
      // The later single-thread batch finishes first with a comment larger
      // than the remaining budget. Ordering must still let the earlier batch
      // consume the budget and drop this comment.
      second.d.resolve({
        data: {
          data: {
            node: {
              comments: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ ...commentNode(999), body: 'y'.repeat(5_000) }],
              },
            },
          },
        },
      });
      await flush();
      first.d.resolve(batchResponse(first.body.variables));

      const result = await resultPromise;

      expect(result.truncated).toBe(true);
      for (let index = 0; index < 5; index += 1) {
        expect(result.commentsByThread[index]).toHaveLength(2);
      }
      expect(result.commentsByThread[5]).toHaveLength(1);
    });

    it('keeps successive pages of a thread dependent on its previous cursor across rounds', async () => {
      let round = 0;
      const request = jest.fn(
        async (_path: string, body: { variables: Record<string, unknown> }) => {
          round += 1;
          const data: Record<string, unknown> = {};
          for (const key of Object.keys(body.variables)) {
            if (!key.startsWith('id')) continue;
            const index = Number(key.slice(2));
            const threadId = body.variables[key] as string;
            data[`t${index}`] = {
              comments: {
                pageInfo: {
                  hasNextPage: round === 1,
                  endCursor: round === 1 ? `${threadId}_next` : null,
                },
                nodes: [commentNode(round * 100 + index)],
              },
            };
          }
          return { data: { data } };
        }
      );
      const threads = [overflowThread(0), overflowThread(1)];

      const result = await fetchAllThreadsComments({
        octokit: { request } as never,
        threads,
      });

      expect(request).toHaveBeenCalledTimes(2);
      const secondVariables = (
        request.mock.calls[1] as [string, { variables: Record<string, unknown> }]
      )[1].variables;
      expect(secondVariables).toMatchObject({
        id0: 'thread_0',
        after0: 'thread_0_next',
        id1: 'thread_1',
        after1: 'thread_1_next',
      });
      expect(result.truncated).toBe(false);
      expect(result.commentsByThread[0]?.map(comment => comment.databaseId)).toEqual([0, 100, 200]);
      expect(result.commentsByThread[1]?.map(comment => comment.databaseId)).toEqual([
        10, 101, 201,
      ]);
    });

    it('ignores failures from speculative batches made unnecessary by an earlier byte cutoff', async () => {
      const pending: Array<{
        body: { variables: Record<string, unknown>; request?: { signal?: AbortSignal } };
        d: Deferred<unknown>;
      }> = [];
      const request = jest.fn(
        (
          _path: string,
          body: { variables: Record<string, unknown>; request?: { signal?: AbortSignal } }
        ) => {
          const d = deferred<unknown>();
          pending.push({ body, d });
          return d.promise;
        }
      );
      const threads = Array.from({ length: 20 }, (_, index) => overflowThread(index));
      const resultPromise = fetchAllThreadsComments({
        octokit: { request } as never,
        threads,
        maxBytes: 6_000,
      });

      expect(request).toHaveBeenCalledTimes(3);
      const first = pending[0];
      const second = pending[1];
      const third = pending[2];
      if (!first || !second || !third) throw new Error('expected three concurrent batches');
      first.d.resolve(
        batchResponse(first.body.variables, () => [
          { ...commentNode(500), body: 'z'.repeat(20_000) },
        ])
      );
      const result = await resultPromise;
      expect(result.truncated).toBe(true);
      expect(request).toHaveBeenCalledTimes(3);
      expect(second.body.request?.signal?.aborted).toBe(true);
      expect(third.body.request?.signal?.aborted).toBe(true);
      result.commentsByThread.forEach(comments => {
        expect(comments).toHaveLength(1);
      });
      // Late rejections from the cancelled speculative batches must be handled.
      second.d.reject(new Error('speculative batch one failed'));
      third.d.reject(new Error('speculative batch two failed'));
      await flush();
    });

    it('propagates a relevant batch failure and cancels outstanding requests', async () => {
      const outer = new AbortController();
      const pending: Array<{
        body: { variables: Record<string, unknown>; request?: { signal?: AbortSignal } };
        d: Deferred<unknown>;
      }> = [];
      const request = jest.fn(
        (
          _path: string,
          body: { variables: Record<string, unknown>; request?: { signal?: AbortSignal } }
        ) => {
          const d = deferred<unknown>();
          body.request?.signal?.addEventListener(
            'abort',
            () => d.reject(new Error('cancelled in-flight request')),
            { once: true }
          );
          pending.push({ body, d });
          return d.promise;
        }
      );
      const threads = Array.from({ length: 15 }, (_, index) => overflowThread(index));
      const resultPromise = fetchAllThreadsComments({
        octokit: { request } as never,
        threads,
        signal: outer.signal,
      });

      expect(request).toHaveBeenCalledTimes(3);
      const first = pending[0];
      const second = pending[1];
      const third = pending[2];
      if (!first || !second || !third) throw new Error('expected three concurrent batches');
      first.d.reject(new Error('provider failed'));
      await expect(resultPromise).rejects.toThrow('provider failed');

      expect(second.body.request?.signal?.aborted).toBe(true);
      expect(third.body.request?.signal?.aborted).toBe(true);
      expect(outer.signal.aborted).toBe(false);
      await flush();
    });

    it('stops launching after an outer abort mid-walk and surfaces the abort error', async () => {
      const outer = new AbortController();
      const pending: Array<{
        body: { variables: Record<string, unknown>; request?: { signal?: AbortSignal } };
        d: Deferred<unknown>;
      }> = [];
      const request = jest.fn(
        (
          _path: string,
          body: { variables: Record<string, unknown>; request?: { signal?: AbortSignal } }
        ) => {
          const d = deferred<unknown>();
          body.request?.signal?.addEventListener(
            'abort',
            () => d.reject(new Error('cancelled in-flight request')),
            { once: true }
          );
          pending.push({ body, d });
          return d.promise;
        }
      );
      const threads = Array.from({ length: 20 }, (_, index) => overflowThread(index));
      const resultPromise = fetchAllThreadsComments({
        octokit: { request } as never,
        threads,
        signal: outer.signal,
      });

      expect(request).toHaveBeenCalledTimes(3);
      const first = pending[0];
      const second = pending[1];
      if (!first || !second) throw new Error('expected concurrent batches');
      // Resolve one request, then abort while later batches are outstanding.
      // The walk must refuse to launch replacements on the next iteration.
      first.d.resolve(batchResponse(first.body.variables));
      outer.abort();

      await expect(resultPromise).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      expect(request).toHaveBeenCalledTimes(3);
      expect(second.body.request?.signal?.aborted).toBe(true);
      await flush();
    });
  });
});
