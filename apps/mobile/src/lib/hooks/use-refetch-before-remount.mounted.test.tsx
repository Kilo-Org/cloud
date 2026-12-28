import {
  InfiniteQueryObserver,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from '@tanstack/react-query';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';
import { useRefetchBeforeRemount } from '@/lib/hooks/use-refetch-before-remount';

type Page = { items: { id: string }[] };

const page = (id: string): Page => ({ items: [{ id }] });
const noop = () => undefined;

type ProbeHolder = {
  retry?: () => void;
  isRetrying: boolean;
};

function Probe({
  queryPrefixes,
  remount,
  holder,
}: {
  queryPrefixes: readonly (readonly unknown[])[];
  remount: () => void;
  holder: ProbeHolder;
}) {
  const { retry, isRetrying } = useRefetchBeforeRemount(queryPrefixes, remount);
  holder.retry = retry;
  holder.isRetrying = isRetrying;
  return null;
}

const makeClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function mountHook(
  client: QueryClient,
  queryPrefixes: readonly (readonly unknown[])[],
  remount: () => void
) {
  const holder: ProbeHolder = { isRetrying: false };
  act(() => {
    TestRenderer.create(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Probe, { queryPrefixes, remount, holder })
      )
    );
  });
  return { holder };
}

function remountSignal() {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  let count = 0;
  return {
    remount: () => {
      count += 1;
      resolve(undefined);
    },
    promise,
    count: () => count,
  };
}

async function runRetry(holder: ProbeHolder, remounted: Promise<undefined>) {
  await act(async () => {
    holder.retry?.();
    await remounted;
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

describe('useRefetchBeforeRemount', () => {
  it('refetches active non-infinite queries under the declared prefixes', async () => {
    const client = makeClient();
    const prefix = [['user']] as const;
    const key = [...prefix, { input: {} }];
    const calls: string[] = [];
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
    const queryFn = async () => {
      calls.push('user');
      return { id: 'u1' };
    };
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn,
      staleTime: Infinity,
    });
    observer.subscribe(noop);
    await observer.refetch();
    calls.length = 0;

    const signal = remountSignal();
    const { holder } = mountHook(client, [prefix], signal.remount);
    await runRetry(holder, signal.promise);

    expect(calls).toEqual(['user']);
    expect(holder.isRetrying).toBe(false);
  });

  it('reconciles an active multi-page infinite query to page one only', async () => {
    const client = makeClient();
    const prefix = [['cliSessionsV2']] as const;
    const key = [...prefix, { input: { organizationId: 'org-1' } }];
    const calls: number[] = [];
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
    const queryFn = async ({ pageParam }: { pageParam: number }): Promise<Page> => {
      calls.push(pageParam);
      return page(`p${pageParam}`);
    };
    const observer = new InfiniteQueryObserver(client, {
      queryKey: key,
      queryFn,
      initialPageParam: 0,
      getNextPageParam: (_lastPage, _allPages, lastPageParam: number) => lastPageParam + 1,
      staleTime: Infinity,
    });
    observer.subscribe(noop);
    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    calls.length = 0;

    const signal = remountSignal();
    const { holder } = mountHook(client, [prefix], signal.remount);
    await runRetry(holder, signal.promise);

    expect(calls).toEqual([0]);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(1);
    expect(signal.count()).toBe(1);
  });

  it('re-anchors a trimmed infinite cursor so recovery fetches page one', async () => {
    const client = makeClient();
    const prefix = [['cliSessionsV2']] as const;
    const key = [...prefix, { input: { organizationId: 'org-1' } }];
    const calls: number[] = [];
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
    const queryFn = async ({ pageParam }: { pageParam: number }): Promise<Page> => {
      calls.push(pageParam);
      return page(`p${pageParam}`);
    };
    const observer = new InfiniteQueryObserver(client, {
      queryKey: key,
      queryFn,
      initialPageParam: 0,
      getNextPageParam: (_lastPage, _allPages, lastPageParam: number) => lastPageParam + 1,
      maxPages: 2,
      staleTime: Infinity,
    });
    observer.subscribe(noop);
    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pageParams).toEqual([1, 2]);
    calls.length = 0;

    const signal = remountSignal();
    const { holder } = mountHook(client, [prefix], signal.remount);
    await runRetry(holder, signal.promise);

    expect(calls).toEqual([0]);
    expect(observer.getCurrentResult().data).toEqual({
      pages: [page('p0')],
      pageParams: [0],
    });
  });

  it('evicts inactive standard and infinite entries without fetching them', async () => {
    const client = makeClient();
    const prefix = [['cliSessionsV2']] as const;
    const standardKey = [...prefix, { input: { variant: 'standard' } }];
    const standardCalls: string[] = [];
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
    const standardQueryFn = async () => {
      standardCalls.push('standard');
      return { id: 's' };
    };
    await client.fetchQuery({
      queryKey: standardKey,
      queryFn: standardQueryFn,
      staleTime: Infinity,
    });

    const infiniteKey = [...prefix, { input: { variant: 'infinite' } }];
    const infiniteCalls: number[] = [];
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
    const infiniteQueryFn = async ({ pageParam }: { pageParam: number }): Promise<Page> => {
      infiniteCalls.push(pageParam);
      return page(`p${pageParam}`);
    };
    const observer = new InfiniteQueryObserver(client, {
      queryKey: infiniteKey,
      queryFn: infiniteQueryFn,
      initialPageParam: 0,
      getNextPageParam: (_lastPage, _allPages, lastPageParam: number) => lastPageParam + 1,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(noop);
    await observer.refetch();
    await observer.fetchNextPage();
    unsubscribe();
    expect(client.getQueryState(standardKey)).toBeDefined();
    expect(client.getQueryState(infiniteKey)).toBeDefined();
    standardCalls.length = 0;
    infiniteCalls.length = 0;

    const signal = remountSignal();
    const { holder } = mountHook(client, [prefix], signal.remount);
    await runRetry(holder, signal.promise);

    expect(standardCalls).toEqual([]);
    expect(infiniteCalls).toEqual([]);
    expect(client.getQueryState(standardKey)).toBeUndefined();
    expect(client.getQueryState(infiniteKey)).toBeUndefined();
  });

  it('evicts a poisoned inactive payload before remounting the crashed screen', async () => {
    const client = makeClient();
    const prefix = [['webhookTriggers']] as const;
    const poisonedKey = [...prefix, { input: {} }];
    let calls = 0;
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
    const queryFn = async () => {
      calls += 1;
      return { poisoned: true };
    };
    await client.fetchQuery({ queryKey: poisonedKey, queryFn, staleTime: Infinity });
    calls = 0;

    const signal = remountSignal();
    const dataAtRemount: unknown[] = [];
    const remount = () => {
      dataAtRemount.push(client.getQueryData(poisonedKey));
      signal.remount();
    };
    const { holder } = mountHook(client, [prefix], remount);
    await runRetry(holder, signal.promise);

    expect(dataAtRemount).toEqual([undefined]);
    expect(calls).toBe(0);
  });

  it('does not fetch or remove disabled active queries', async () => {
    const client = makeClient();
    const prefix = [['organizations']] as const;
    const key = [...prefix, { input: {} }];
    client.setQueryData(key, { id: 'org-1' });
    const calls: string[] = [];
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: () => {
        calls.push('organizations');
        return Promise.resolve({ id: 'org-1' });
      },
      enabled: false,
      staleTime: Infinity,
    });
    observer.subscribe(noop);

    const signal = remountSignal();
    const { holder } = mountHook(client, [prefix], signal.remount);
    await runRetry(holder, signal.promise);

    expect(calls).toEqual([]);
    expect(client.getQueryData(key)).toEqual({ id: 'org-1' });
    expect(client.getQueryState(key)).toBeDefined();
  });

  it('leaves queries outside the declared prefixes untouched', async () => {
    const client = makeClient();
    const outsideKey = [['modelPreferences'], { input: {} }];
    const calls: string[] = [];
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
    const queryFn = async () => {
      calls.push('modelPreferences');
      return { id: 'pref' };
    };
    await client.fetchQuery({ queryKey: outsideKey, queryFn, staleTime: Infinity });
    calls.length = 0;

    const signal = remountSignal();
    const { holder } = mountHook(client, [[['user']]], signal.remount);
    await runRetry(holder, signal.promise);

    expect(calls).toEqual([]);
    expect(client.getQueryData(outsideKey)).toEqual({ id: 'pref' });
  });

  it('remounts without touching the cache when no prefixes are declared', async () => {
    const client = makeClient();
    const key = [['user'], { input: {} }];
    client.setQueryData(key, { id: 'u1' });
    const remove = vi.spyOn(client, 'removeQueries');
    const refetch = vi.spyOn(client, 'refetchQueries');

    const signal = remountSignal();
    const { holder } = mountHook(client, [], signal.remount);
    await runRetry(holder, signal.promise);

    expect(remove).not.toHaveBeenCalled();
    expect(refetch).not.toHaveBeenCalled();
    expect(client.getQueryData(key)).toEqual({ id: 'u1' });
    expect(signal.count()).toBe(1);
  });

  it('remounts at the deadline even when an active refetch never settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const client = makeClient();
    const prefix = [['agentProfiles']] as const;
    const key = [...prefix, { input: {} }];
    const pending = Promise.withResolvers<{ id: string }>();
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: () => pending.promise,
      staleTime: Infinity,
    });
    observer.subscribe(noop);

    const signal = remountSignal();
    const { holder } = mountHook(client, [prefix], signal.remount);
    act(() => {
      holder.retry?.();
    });
    expect(holder.isRetrying).toBe(true);
    expect(signal.count()).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(signal.count()).toBe(1);
    expect(holder.isRetrying).toBe(false);
    vi.useRealTimers();
  });
});
