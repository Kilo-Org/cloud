import { createElement, useState } from 'react';
import { act } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type FetchToCompletionResult,
  useFetchToCompletion,
} from '@/lib/pr-review/diff/pr-review-file-list-state';
import { renderWithProviders } from '@/test/render-with-providers';

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubPrReview: {
      listFiles: {
        infiniteQueryOptions: () => ({}),
      },
    },
  }),
}));

vi.mock('@/lib/pr-review/viewed-files', () => ({
  getViewedFiles: vi.fn(),
  toggleViewedFile: vi.fn(),
}));

type QueryStub = Parameters<typeof useFetchToCompletion>[0];

const PAGE = { pages: [{ files: [{ path: 'a.ts' }] }] };

function stubQuery(overrides: Record<string, unknown>): QueryStub {
  return {
    isFetching: false,
    hasNextPage: true,
    data: PAGE,
    dataUpdatedAt: 100,
    fetchNextPage: vi.fn(),
    ...overrides,
  } as unknown as QueryStub;
}

const DEFAULT_FILES = [{ path: 'a.ts' }];
let nextKey = 0;
const mounted = new Set<{ unmount: () => void }>();

afterEach(() => {
  for (const probe of mounted) {
    probe.unmount();
  }
  mounted.clear();
});

function uniqueKey(): string {
  nextKey += 1;
  return `file-list-test-${nextKey}`;
}

function Probe({
  queryRef,
  queryKey,
  files,
  holder,
  rerender,
}: {
  queryRef: { current: QueryStub };
  queryKey: string;
  files: readonly { path: string }[];
  holder: { current: FetchToCompletionResult | null };
  rerender: { current: () => void };
}) {
  const [, setRenderCount] = useState(0);
  rerender.current = () => {
    setRenderCount(count => count + 1);
  };
  holder.current = useFetchToCompletion(queryRef.current, queryKey, { files, totalFiles: 200 });
  return null;
}

async function mountProbe(
  overrides: Record<string, unknown>,
  options: { queryKey?: string; files?: readonly { path: string }[] } = {}
) {
  const holder: { current: FetchToCompletionResult | null } = { current: null };
  const queryRef = { current: stubQuery(overrides) };
  const rerender: { current: () => void } = { current: () => undefined };
  const queryKey = options.queryKey ?? uniqueKey();
  const files = options.files ?? DEFAULT_FILES;
  const rendered = await renderWithProviders(
    createElement(Probe, { queryRef, queryKey, files, holder, rerender })
  );
  const probe = {
    unmount: (): void => {
      mounted.delete(probe);
      rendered.unmount();
    },
  };
  mounted.add(probe);
  return {
    holder,
    unmount: probe.unmount,
    update: (parts: Record<string, unknown>): void => {
      queryRef.current = stubQuery({ ...overrides, ...parts });
      act(() => {
        rerender.current();
      });
    },
  };
}

function current(holder: { current: FetchToCompletionResult | null }): FetchToCompletionResult {
  const result = holder.current;
  if (!result) {
    throw new Error('probe did not render');
  }
  return result;
}

describe('useFetchToCompletion failure phase', () => {
  it('retains the failure while the query data version is unchanged', async () => {
    const pageError = new Error('later page failed');
    const fetchNextPage = vi.fn(async () => {
      await Promise.resolve();
      return { data: PAGE, hasNextPage: true, error: pageError, dataUpdatedAt: 100 };
    });
    const { holder, update } = await mountProbe({ fetchNextPage });
    await act(async () => {
      await current(holder).run();
    });

    expect(fetchNextPage).toHaveBeenCalledTimes(1);
    expect(current(holder).failure).toMatchObject({ kind: 'load-all-failed', at: 100 });
    expect(current(holder).feedback.status).toBe('failed');

    // Same data version: the failure is still the truth about this list.
    update({ dataUpdatedAt: 100 });

    expect(current(holder).failure).not.toBeNull();
  });

  it('retires a failure published after a refetch already advanced the version', async () => {
    const pageError = new Error('later page failed');
    const fetchNextPage = vi.fn(async () => {
      await Promise.resolve();
      return { data: PAGE, hasNextPage: true, error: pageError, dataUpdatedAt: 100 };
    });
    // The live version moved before the loop ran, and the failed page reports
    // the version it was requested at.
    const { holder } = await mountProbe({ fetchNextPage, dataUpdatedAt: 300 });
    await act(async () => {
      await current(holder).run();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(current(holder).failure).toBeNull();
    expect(current(holder).feedback.status).toBe('idle');
  });

  it('retires the failure once a page lands beyond the version it failed at', async () => {
    const pageError = new Error('later page failed');
    const fetchNextPage = vi.fn(async () => {
      await Promise.resolve();
      return { data: PAGE, hasNextPage: true, error: pageError, dataUpdatedAt: 100 };
    });
    const { holder, update } = await mountProbe({ fetchNextPage });
    await act(async () => {
      await current(holder).run();
    });
    expect(current(holder).failure).not.toBeNull();

    update({ dataUpdatedAt: 200 });

    expect(current(holder).failure).toBeNull();
    expect(current(holder).feedback.status).toBe('idle');
  });

  it('leaves a background refetch alone: Load all while the query is fetching runs nothing', async () => {
    const fetchNextPage = vi.fn<() => Promise<Record<string, unknown>>>();
    fetchNextPage.mockResolvedValue({
      data: PAGE,
      hasNextPage: false,
      error: null,
      dataUpdatedAt: 200,
    });
    const { holder } = await mountProbe({ isFetching: true, fetchNextPage });

    await act(async () => {
      await current(holder).run();
    });

    // fetchNextPage would cancel the refresh in flight and append to the old
    // pages; the surface's admission covers its own attempts, not the query's.
    expect(fetchNextPage).not.toHaveBeenCalled();
    expect(current(holder).feedback.status).toBe('idle');
  });

  it('stops issuing pages after the signal aborts and abandons pending feedback to idle', async () => {
    const gate = Promise.withResolvers<undefined>();
    const fetchNextPage = vi.fn(async () => {
      await gate.promise;
      return { data: PAGE, hasNextPage: true, error: null, dataUpdatedAt: 100 };
    });
    const { holder } = await mountProbe({ fetchNextPage });
    const controller = new AbortController();
    let running: Promise<void> = Promise.resolve();
    act(() => {
      running = current(holder).run(controller.signal);
    });
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
    expect(current(holder).feedback.status).toBe('pending');

    controller.abort();
    expect(current(holder).feedback.status).toBe('pending');

    gate.resolve(undefined);
    await act(async () => {
      await running;
    });

    expect(fetchNextPage).toHaveBeenCalledTimes(1);
    expect(current(holder).feedback.status).toBe('idle');
    expect(current(holder).failure).toBeNull();
  });

  it('stops between pages when the signal aborts mid-run', async () => {
    const controller = new AbortController();
    const fetchNextPage = vi.fn(() => {
      controller.abort();
      return Promise.resolve({ data: PAGE, hasNextPage: true, error: null, dataUpdatedAt: 100 });
    });
    const { holder } = await mountProbe({ fetchNextPage });

    await act(async () => {
      await current(holder).run(controller.signal);
    });

    expect(fetchNextPage).toHaveBeenCalledTimes(1);
    expect(current(holder).feedback.status).toBe('idle');
    expect(current(holder).failure).toBeNull();
  });

  it('abandons pending feedback to idle when a page rejects after abort', async () => {
    const gate = Promise.withResolvers<undefined>();
    const fetchNextPage = vi.fn(async () => {
      await gate.promise;
      throw new Error('page request failed');
    });
    const { holder } = await mountProbe({ fetchNextPage });
    const controller = new AbortController();
    let running: Promise<void> = Promise.resolve();
    act(() => {
      running = current(holder).run(controller.signal);
    });
    expect(fetchNextPage).toHaveBeenCalledTimes(1);

    controller.abort();
    gate.resolve(undefined);
    await act(async () => {
      await running;
    });

    expect(fetchNextPage).toHaveBeenCalledTimes(1);
    expect(current(holder).feedback.status).toBe('idle');
    expect(current(holder).failure).toBeNull();
  });

  it('does not start when the signal is already aborted', async () => {
    const fetchNextPage = vi.fn();
    const { holder } = await mountProbe({ fetchNextPage });
    const controller = new AbortController();
    controller.abort();

    await act(async () => {
      await current(holder).run(controller.signal);
    });

    expect(fetchNextPage).not.toHaveBeenCalled();
    expect(current(holder).feedback.status).toBe('idle');
  });

  it('stops after the in-flight page when the surface unmounts mid-run', async () => {
    const gate = Promise.withResolvers<undefined>();
    const fetchNextPage = vi.fn(async () => {
      await gate.promise;
      return { data: PAGE, hasNextPage: true, error: null, dataUpdatedAt: 100 };
    });
    const { holder, unmount } = await mountProbe({ fetchNextPage });
    let running: Promise<void> = Promise.resolve();
    act(() => {
      running = current(holder).run();
    });

    unmount();
    gate.resolve(undefined);
    await act(async () => {
      await running;
    });

    expect(fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('stops at the page ceiling even while hasNextPage stays true', async () => {
    const fetchNextPage = vi.fn(async () => {
      await Promise.resolve();
      return { data: PAGE, hasNextPage: true, error: null, dataUpdatedAt: 100 };
    });
    const pages = Array.from({ length: 59 }, () => ({ files: [{ path: 'a.ts' }] }));
    const { holder } = await mountProbe({ fetchNextPage, data: { pages } });

    await act(async () => {
      await current(holder).run();
    });

    expect(fetchNextPage).toHaveBeenCalledTimes(1);
    expect(current(holder).feedback.status).toBe('succeeded');
    expect(current(holder).failure).toBeNull();
  });

  it('does not fetch when the page ceiling is already reached', async () => {
    const fetchNextPage = vi.fn();
    const pages = Array.from({ length: 60 }, () => ({ files: [{ path: 'a.ts' }] }));
    const { holder } = await mountProbe({ fetchNextPage, data: { pages } });

    await act(async () => {
      await current(holder).run();
    });

    expect(fetchNextPage).not.toHaveBeenCalled();
    expect(current(holder).failure).toBeNull();
  });

  it('admits one run at a time: a second run while the first is pending issues one request', async () => {
    const gate = Promise.withResolvers<undefined>();
    const fetchNextPage = vi.fn(async () => {
      await gate.promise;
      return { data: PAGE, hasNextPage: false, error: null, dataUpdatedAt: 100 };
    });
    const { holder } = await mountProbe({ fetchNextPage });
    act(() => {
      void current(holder).run();
    });
    expect(current(holder).feedback.status).toBe('pending');

    await act(async () => {
      await current(holder).run();
    });
    expect(fetchNextPage).toHaveBeenCalledTimes(1);

    gate.resolve(undefined);
    await act(async () => {
      await Promise.resolve();
    });
    expect(current(holder).feedback.status).toBe('succeeded');
  });

  it('reports loaded files from the deduplicated list instead of summing raw pages', async () => {
    const { holder } = await mountProbe({
      data: { pages: [{ files: [{ path: 'a.ts' }, { path: 'a.ts' }] }] },
    });

    expect(current(holder).loadedFiles).toBe(1);
  });

  it('shares pending, failure, and admission across views with the same query key', async () => {
    const queryKey = uniqueKey();
    const gate = Promise.withResolvers<undefined>();
    const fetchNextPage = vi.fn(async () => {
      await gate.promise;
      return {
        data: PAGE,
        hasNextPage: false,
        error: new Error('later page failed'),
        dataUpdatedAt: 100,
      };
    });
    const first = await mountProbe({ fetchNextPage }, { queryKey });
    const second = await mountProbe({ fetchNextPage }, { queryKey });
    let running: Promise<void> = Promise.resolve();
    act(() => {
      running = current(first.holder).run();
    });

    expect(current(first.holder).feedback.status).toBe('pending');
    expect(current(second.holder).feedback.status).toBe('pending');

    await act(async () => {
      await current(second.holder).run();
    });
    expect(fetchNextPage).toHaveBeenCalledTimes(1);

    gate.resolve(undefined);
    await act(async () => {
      await running;
    });

    expect(current(second.holder).feedback.status).toBe('failed');
    expect(current(second.holder).failure).toMatchObject({ kind: 'load-all-failed', at: 100 });
    expect(current(first.holder).failure).toEqual(current(second.holder).failure);
  });

  it('keeps a shared run alive when one view unmounts and stops it when the last unmounts', async () => {
    const queryKey = uniqueKey();
    const gate = Promise.withResolvers<undefined>();
    let fetchCount = 0;
    const fetchNextPage = vi.fn(async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        await gate.promise;
        return { data: PAGE, hasNextPage: true, error: null, dataUpdatedAt: 100 };
      }
      return {
        data: { pages: [{ files: [{ path: 'a.ts' }] }, { files: [{ path: 'b.ts' }] }] },
        hasNextPage: false,
        error: null,
        dataUpdatedAt: 100,
      };
    });
    const first = await mountProbe({ fetchNextPage }, { queryKey });
    const second = await mountProbe({ fetchNextPage }, { queryKey });
    let running: Promise<void> = Promise.resolve();
    act(() => {
      running = current(first.holder).run();
    });

    first.unmount();
    expect(current(second.holder).feedback.status).toBe('pending');

    // The remaining subscriber still observes the run, so it continues to the
    // next page.
    await act(async () => {
      gate.resolve(undefined);
      await running;
    });
    expect(fetchNextPage).toHaveBeenCalledTimes(2);
    expect(current(second.holder).feedback.status).toBe('succeeded');

    const thirdKey = uniqueKey();
    const stopGate = Promise.withResolvers<undefined>();
    const stopFetch = vi.fn(async () => {
      await stopGate.promise;
      return { data: PAGE, hasNextPage: true, error: null, dataUpdatedAt: 100 };
    });
    const third = await mountProbe({ fetchNextPage: stopFetch }, { queryKey: thirdKey });
    const fourth = await mountProbe({ fetchNextPage: stopFetch }, { queryKey: thirdKey });
    let stopRunning: Promise<void> = Promise.resolve();
    act(() => {
      stopRunning = current(third.holder).run();
    });

    third.unmount();
    fourth.unmount();
    await act(async () => {
      stopGate.resolve(undefined);
      await stopRunning;
    });

    expect(stopFetch).toHaveBeenCalledTimes(1);
  });
});
