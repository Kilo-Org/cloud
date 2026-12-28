import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { useCursorPagination } from './useCursorPagination';

type CursorPage<TEntry> = {
  entries: TEntry[];
  cursor: string | null;
  hasMore: boolean;
};

type HookProps = {
  initialData: CursorPage<string> | undefined;
  fetchMore: (cursor: string) => Promise<CursorPage<string>>;
  resetKey: unknown;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function page(entries: string[], cursor: string | null, hasMore: boolean): CursorPage<string> {
  return { entries, cursor, hasMore };
}

describe('useCursorPagination synchronous first render', () => {
  it('renders initialData entries without waiting for an effect', () => {
    const fetchMore = jest.fn(async () => page([], null, false));
    let result: ReturnType<typeof useCursorPagination<string>> | undefined;

    function Probe() {
      result = useCursorPagination({
        initialData: page(['first'], 'cursor-1', true),
        fetchMore,
        resetKey: 'org-1',
      });
      return null;
    }

    renderToStaticMarkup(createElement(Probe));

    expect(result?.entries).toEqual(['first']);
    expect(result?.hasMore).toBe(true);
    expect(result?.isLoadingMore).toBe(false);
  });
});

describe('useCursorPagination stateful behavior', () => {
  let root: Root;
  let cleanup: () => void;
  let currentProps: HookProps;
  let latest: ReturnType<typeof useCursorPagination<string>> | undefined;

  beforeEach(async () => {
    latest = undefined;
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };

    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    root = createRoot(element);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  function Probe() {
    latest = useCursorPagination(currentProps);
    return null;
  }

  function render(props: HookProps) {
    currentProps = props;
    act(() => {
      root.render(createElement(Probe));
    });
    if (!latest) throw new Error('Hook did not render');
  }

  function current() {
    if (!latest) throw new Error('Hook did not render');
    return latest;
  }

  it('appends extra pages and keeps them across initialData refetches', async () => {
    const fetchMore = jest.fn<(cursor: string) => Promise<CursorPage<string>>>(async () =>
      page(['second'], null, false)
    );
    render({
      initialData: page(['first'], 'cursor-1', true),
      fetchMore,
      resetKey: 'org-1',
    });

    await act(async () => {
      await current().loadMore();
    });

    expect(fetchMore).toHaveBeenCalledWith('cursor-1');
    expect(current().entries).toEqual(['first', 'second']);
    expect(current().hasMore).toBe(false);

    // A refetch replaces the first-page reference; loaded extra pages stay.
    render({
      initialData: page(['first-refreshed'], 'cursor-1-refreshed', true),
      fetchMore,
      resetKey: 'org-1',
    });

    expect(current().entries).toEqual(['first-refreshed', 'second']);
    expect(current().hasMore).toBe(false);
  });

  it('ignores a stale in-flight resolution after resetKey changes', async () => {
    const pendingA = deferred<CursorPage<string>>();
    const fetchMore = jest.fn<(cursor: string) => Promise<CursorPage<string>>>(
      () => pendingA.promise
    );
    render({
      initialData: page(['a-first'], 'cursor-a', true),
      fetchMore,
      resetKey: 'org-a',
    });

    let loadPromiseA!: Promise<void>;
    act(() => {
      loadPromiseA = current().loadMore();
    });
    expect(current().isLoadingMore).toBe(true);

    render({
      initialData: page(['b-first'], 'cursor-b', true),
      fetchMore,
      resetKey: 'org-b',
    });
    expect(current().entries).toEqual(['b-first']);
    expect(current().hasMore).toBe(true);
    expect(current().isLoadingMore).toBe(false);

    // B loads a page before A settles, so a late A resolution must not replace
    // B's already appended pages or cursor.
    fetchMore.mockResolvedValueOnce(page(['b-second'], 'cursor-b-2', true));
    await act(async () => {
      await current().loadMore();
    });
    expect(current().entries).toEqual(['b-first', 'b-second']);
    expect(current().hasMore).toBe(true);

    await act(async () => {
      pendingA.resolve(page(['a-second'], null, false));
      await loadPromiseA;
    });

    expect(current().entries).toEqual(['b-first', 'b-second']);
    expect(current().hasMore).toBe(true);
    expect(current().isLoadingMore).toBe(false);

    fetchMore.mockResolvedValueOnce(page(['b-third'], null, false));
    await act(async () => {
      await current().loadMore();
    });
    expect(current().entries).toEqual(['b-first', 'b-second', 'b-third']);
    expect(fetchMore).toHaveBeenLastCalledWith('cursor-b-2');
  });

  it('ignores a stale in-flight rejection after resetKey changes', async () => {
    const pending = deferred<CursorPage<string>>();
    const fetchMore = jest.fn(() => pending.promise);
    render({
      initialData: page(['a-first'], 'cursor-a', true),
      fetchMore,
      resetKey: 'org-a',
    });

    let loadPromise!: Promise<void>;
    act(() => {
      loadPromise = current().loadMore();
    });
    const settled = loadPromise.then(
      () => 'resolved',
      () => 'rejected'
    );

    render({
      initialData: page(['b-first'], 'cursor-b', true),
      fetchMore,
      resetKey: 'org-b',
    });

    await act(async () => {
      pending.reject(new Error('stale failure'));
      expect(await settled).toBe('resolved');
    });

    expect(current().entries).toEqual(['b-first']);
    expect(current().isLoadingMore).toBe(false);
  });

  it('resets loading state on error so a retry can succeed', async () => {
    const fetchMore = jest
      .fn<(cursor: string) => Promise<CursorPage<string>>>()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(page(['second'], null, false));
    render({
      initialData: page(['first'], 'cursor-1', true),
      fetchMore,
      resetKey: 'org-1',
    });

    let caught: unknown;
    await act(async () => {
      try {
        await current().loadMore();
      } catch (error) {
        caught = error;
      }
    });

    expect(caught).toBeInstanceOf(Error);
    expect(current().entries).toEqual(['first']);
    expect(current().hasMore).toBe(true);
    expect(current().isLoadingMore).toBe(false);

    await act(async () => {
      await current().loadMore();
    });
    expect(fetchMore).toHaveBeenCalledTimes(2);
    expect(current().entries).toEqual(['first', 'second']);
  });

  it('ignores a stale loadMore reference captured before resetKey changes', async () => {
    const fetchMore = jest.fn<(cursor: string) => Promise<CursorPage<string>>>(async () =>
      page(['second'], null, false)
    );
    render({
      initialData: page(['a-first'], 'cursor-a', true),
      fetchMore,
      resetKey: 'org-a',
    });
    const staleLoadMore = current().loadMore;

    render({
      initialData: page(['b-first'], 'cursor-b', true),
      fetchMore,
      resetKey: 'org-b',
    });

    await act(async () => {
      await staleLoadMore();
    });

    expect(fetchMore).not.toHaveBeenCalled();
    expect(current().entries).toEqual(['b-first']);
    expect(current().hasMore).toBe(true);
    expect(current().isLoadingMore).toBe(false);
  });

  it('drops extra pages when initialData becomes undefined for the same key', async () => {
    const fetchMore = jest.fn<(cursor: string) => Promise<CursorPage<string>>>(async () =>
      page(['second'], 'cursor-2', true)
    );
    render({
      initialData: page(['first'], 'cursor-1', true),
      fetchMore,
      resetKey: 'org-1',
    });

    await act(async () => {
      await current().loadMore();
    });
    expect(current().entries).toEqual(['first', 'second']);

    render({
      initialData: undefined,
      fetchMore,
      resetKey: 'org-1',
    });

    expect(current().entries).toEqual([]);
    expect(current().hasMore).toBe(false);
    expect(current().isLoadingMore).toBe(false);

    await act(async () => {
      await current().loadMore();
    });
    expect(fetchMore).toHaveBeenCalledTimes(1);

    // Data returning for the same key must start from the fresh first page and
    // cursor rather than reviving the dropped extra pages.
    render({
      initialData: page(['fresh'], 'cursor-fresh', true),
      fetchMore,
      resetKey: 'org-1',
    });

    expect(current().entries).toEqual(['fresh']);
    expect(current().hasMore).toBe(true);

    fetchMore.mockResolvedValueOnce(page(['fresh-second'], null, false));
    await act(async () => {
      await current().loadMore();
    });
    expect(fetchMore).toHaveBeenLastCalledWith('cursor-fresh');
    expect(current().entries).toEqual(['fresh', 'fresh-second']);
  });

  it('ignores an in-flight loadMore when initialData clears for the same key', async () => {
    const pending = deferred<CursorPage<string>>();
    const fetchMore = jest
      .fn<(cursor: string) => Promise<CursorPage<string>>>()
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValueOnce(page(['fresh-second'], null, false));
    render({
      initialData: page(['first'], 'cursor-1', true),
      fetchMore,
      resetKey: 'org-1',
    });

    let staleLoad!: Promise<void>;
    act(() => {
      staleLoad = current().loadMore();
    });
    expect(current().isLoadingMore).toBe(true);

    render({
      initialData: undefined,
      fetchMore,
      resetKey: 'org-1',
    });
    expect(current().isLoadingMore).toBe(false);

    render({
      initialData: page(['fresh'], 'cursor-fresh', true),
      fetchMore,
      resetKey: 'org-1',
    });
    expect(current().entries).toEqual(['fresh']);
    expect(current().isLoadingMore).toBe(false);

    await act(async () => {
      await current().loadMore();
    });
    expect(fetchMore).toHaveBeenLastCalledWith('cursor-fresh');
    expect(current().entries).toEqual(['fresh', 'fresh-second']);

    await act(async () => {
      pending.resolve(page(['stale'], 'cursor-stale', true));
      await staleLoad;
    });

    expect(current().entries).toEqual(['fresh', 'fresh-second']);
    expect(current().hasMore).toBe(false);
    expect(current().isLoadingMore).toBe(false);
  });

  it('deduplicates concurrent loadMore calls in the same generation', async () => {
    const pending = deferred<CursorPage<string>>();
    const fetchMore = jest.fn(() => pending.promise);
    render({
      initialData: page(['first'], 'cursor-1', true),
      fetchMore,
      resetKey: 'org-1',
    });

    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = current().loadMore();
      second = current().loadMore();
    });
    expect(fetchMore).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve(page(['second'], null, false));
      await Promise.all([first, second]);
    });
    expect(current().entries).toEqual(['first', 'second']);
    expect(fetchMore).toHaveBeenCalledTimes(1);
  });
});
