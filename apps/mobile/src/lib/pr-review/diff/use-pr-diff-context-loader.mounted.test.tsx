import { createElement } from 'react';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type ExpandSeparatorItem } from '@/lib/pr-review/diff/pr-diff-list-items';
import { usePrDiffContextLoader } from '@/lib/pr-review/diff/use-pr-diff-context-loader';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

// ── Hoisted mocks ──────────────────────────────────────────────────────────

const queryFnMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubPrReview: {
      getFileLines: {
        queryOptions: (input: unknown, opts: object) => ({
          ...opts,
          queryKey: ['githubPrReview', 'getFileLines', input],
          queryFn: queryFnMock,
        }),
      },
    },
  }),
}));

// ── Helpers ────────────────────────────────────────────────────────────────

type LoaderResult = ReturnType<typeof usePrDiffContextLoader>;

function Probe({ holder }: { holder: { current: LoaderResult | null } }) {
  const result = usePrDiffContextLoader({ owner: 'octocat', repo: 'hello-world', headSha: 'sha' });
  holder.current = result;
  return null;
}

async function mountProbe(): Promise<{ current: LoaderResult | null }> {
  const holder: { current: LoaderResult | null } = { current: null };
  await renderWithProviders(createElement(Probe, { holder }));
  return holder;
}

function current(holder: { current: LoaderResult | null }): LoaderResult {
  const result = holder.current;
  if (!result) {
    throw new Error('probe did not render');
  }
  return result;
}

const ITEM: ExpandSeparatorItem = {
  kind: 'expand-separator',
  key: 'expand:0',
  filePath: 'src/index.ts',
  ref: { owner: 'octocat', repo: 'hello-world', number: 1, ref: 'sha' },
  context: { gapIndex: 0, startLine: 10, endLine: 50 },
  state: 'idle',
};

// ── Tests ──────────────────────────────────────────────────────────────────

describe('usePrDiffContextLoader', () => {
  beforeEach(() => {
    queryFnMock.mockReset();
    queryFnMock.mockResolvedValue({ lines: ['line-a'], totalLines: 1 });
  });

  it('re-expanding the same gap is a react-query cache hit (queryFn runs once)', async () => {
    const holder = await mountProbe();

    act(() => {
      current(holder).handleLoadContext(ITEM, 20);
      current(holder).handleLoadContext(ITEM, 20);
    });

    await waitFor(() => current(holder).expandedContext['src/index.ts']?.[0]?.status === 'partial');
    expect(queryFnMock).toHaveBeenCalledTimes(1);
  });

  it('a provider answer with lines lands as partial with those lines', async () => {
    queryFnMock.mockResolvedValue({ lines: ['line-a'], totalLines: 1 });
    const holder = await mountProbe();

    act(() => {
      current(holder).handleLoadContext(ITEM, 20);
    });

    await waitFor(() => current(holder).expandedContext['src/index.ts']?.[0]?.status === 'partial');
    expect(current(holder).expandedContext['src/index.ts']?.[0]).toEqual({
      status: 'partial',
      lines: ['line-a'],
      totalLines: 1,
    });
  });

  it('a provider answer with no lines marks the gap unavailable', async () => {
    queryFnMock.mockResolvedValue({ lines: [], totalLines: 0 });
    const holder = await mountProbe();

    act(() => {
      current(holder).handleLoadContext(ITEM, 20);
    });

    await waitFor(
      () => current(holder).expandedContext['src/index.ts']?.[0]?.status === 'unavailable'
    );
    expect(current(holder).expandedContext['src/index.ts']?.[0]).toEqual({
      status: 'unavailable',
    });
  });

  it('a NOT_FOUND rejection marks the gap unavailable, not error', async () => {
    queryFnMock.mockRejectedValue({ data: { code: 'NOT_FOUND', message: 'no such ref' } });
    const holder = await mountProbe();

    act(() => {
      current(holder).handleLoadContext(ITEM, 20);
    });

    await waitFor(
      () => current(holder).expandedContext['src/index.ts']?.[0]?.status === 'unavailable'
    );
    expect(current(holder).expandedContext['src/index.ts']?.[0]).toEqual({
      status: 'unavailable',
    });
  });

  it('any other rejection marks the gap error', async () => {
    queryFnMock.mockRejectedValue(new Error('boom'));
    const holder = await mountProbe();

    act(() => {
      current(holder).handleLoadContext(ITEM, 20);
    });

    await waitFor(() => current(holder).expandedContext['src/index.ts']?.[0]?.status === 'error');
    expect(current(holder).expandedContext['src/index.ts']?.[0]).toEqual({
      status: 'error',
      lines: [],
    });
  });

  it('a continuation window starts at the separator cursor and clamps to the gap end', async () => {
    queryFnMock.mockResolvedValue({ lines: ['line-b', 'line-c'], totalLines: 50 });
    const holder = await mountProbe();
    act(() => {
      current(holder).setExpandedContext({
        'src/index.ts': {
          0: { status: 'partial', lines: Array.from({ length: 10 }, (_, i) => `line-${i}`) },
        },
      });
    });
    const continuation: ExpandSeparatorItem = {
      ...ITEM,
      state: 'partial',
      context: { gapIndex: 0, startLine: 20, endLine: 50 },
    };

    act(() => {
      current(holder).handleLoadContext(continuation, 20);
    });

    await waitFor(() => {
      const state = current(holder).expandedContext['src/index.ts']?.[0];
      return state?.status === 'partial' && state.lines.length === 12;
    });
    expect(queryFnMock).toHaveBeenCalledTimes(1);
    expect(queryFnMock.mock.calls[0]?.[0]).toMatchObject({
      queryKey: [
        'githubPrReview',
        'getFileLines',
        { path: 'src/index.ts', startLine: 20, endLine: 39 },
      ],
    });

    act(() => {
      current(holder).handleLoadContext(
        {
          ...continuation,
          context: { gapIndex: 0, startLine: 40, endLine: 50 },
        },
        20
      );
    });

    await waitFor(() => queryFnMock.mock.calls.length === 2);
    expect(queryFnMock.mock.calls[1]?.[0]).toMatchObject({
      queryKey: ['githubPrReview', 'getFileLines', { startLine: 40, endLine: 50 }],
    });
  });
});
