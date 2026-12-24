/* eslint-disable max-lines -- the list and item optimistic-mutation suites share one mocked trpc and query harness. */
import type * as ReactQuery from '@tanstack/react-query';
import type * as React from 'react';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { type TodoItem, type TodoItemDetail, type TodoList } from '@/lib/todos/todo-types';

import { useTodoItemMutations, useTodoListMutations } from './use-todos';

const {
  ORG_ID,
  LIST_ID,
  PATH_FILTER,
  LISTS_KEY,
  ITEMS_KEY,
  detailKey,
  rpc,
  errors,
  notices,
  toastMock,
} = vi.hoisted(() => {
  const organizationId = 'org-1';
  const listId = 'list-1';
  const errorLog: string[] = [];
  const noticeLog: string[] = [];
  return {
    ORG_ID: organizationId,
    LIST_ID: listId,
    PATH_FILTER: { queryKey: [['todos']] },
    LISTS_KEY: [['todos', 'lists', 'list'], { organizationId, includeArchived: true }],
    ITEMS_KEY: [['todos', 'items', 'list'], { listId }],
    detailKey: (id: string) => [['todos', 'items', 'get'], { id }],
    rpc: {
      listsCreate: vi.fn(),
      listsUpdate: vi.fn(),
      listsMove: vi.fn(),
      listsDelete: vi.fn(),
      itemsCreate: vi.fn(),
      itemsUpdate: vi.fn(),
      itemsMove: vi.fn(),
      itemsLinkSession: vi.fn(),
      itemsUnlinkSession: vi.fn(),
    },
    errors: errorLog,
    notices: noticeLog,
    toastMock: Object.assign((message: string) => noticeLog.push(message), {
      error: (message: string) => {
        errorLog.push(message);
      },
    }),
  };
});

let client = new QueryClient();

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof React>('react');
  return { ...actual, useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn };
});
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQueryClient: () => client,
    useMutation: (options: ReactQuery.MutationOptions<unknown, Error, unknown>) => ({
      mutateAsync: (input: unknown) => {
        const owner = client;
        return owner.getMutationCache().build(owner, options).execute(input);
      },
    }),
  };
});
vi.mock('@/lib/trpc', () => {
  const mutation = (fn: unknown) => (options: Record<string, unknown>) => ({
    ...options,
    mutationFn: fn,
  });
  return {
    useTRPC: () => ({
      todos: {
        pathFilter: () => PATH_FILTER,
        lists: {
          list: {
            queryKey: () => LISTS_KEY,
            queryOptions: () => ({ queryKey: LISTS_KEY }),
          },
          create: { mutationOptions: mutation(rpc.listsCreate) },
          update: { mutationOptions: mutation(rpc.listsUpdate) },
          move: { mutationOptions: mutation(rpc.listsMove) },
          delete: { mutationOptions: mutation(rpc.listsDelete) },
        },
        items: {
          list: {
            queryKey: () => ITEMS_KEY,
            queryOptions: () => ({ queryKey: ITEMS_KEY }),
          },
          get: {
            queryKey: ({ id }: { id: string }) => detailKey(id),
            queryOptions: ({ id }: { id: string }) => ({ queryKey: detailKey(id) }),
          },
          create: { mutationOptions: mutation(rpc.itemsCreate) },
          update: { mutationOptions: mutation(rpc.itemsUpdate) },
          move: { mutationOptions: mutation(rpc.itemsMove) },
          linkSession: { mutationOptions: mutation(rpc.itemsLinkSession) },
          unlinkSession: { mutationOptions: mutation(rpc.itemsUnlinkSession) },
        },
      },
    }),
    trpcClient: { todos: { items: { delete: { mutate: vi.fn() } } } },
  };
});
vi.mock('sonner-native', () => ({ toast: toastMock }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

function deferred<T>() {
  return Promise.withResolvers<T>();
}

async function waitForCalls(mock: Mock, count = 1) {
  await vi.waitFor(() => {
    expect(mock).toHaveBeenCalledTimes(count);
  });
}

function list(id: string, overrides: Partial<TodoList> = {}): TodoList {
  return {
    id,
    organizationId: null,
    name: id,
    emoji: null,
    gitUrl: null,
    mode: null,
    model: null,
    variant: null,
    position: '',
    archivedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    openCount: 0,
    ...overrides,
  };
}

function todo(id: string): TodoItem {
  return {
    id,
    listId: LIST_ID,
    title: id,
    notes: null,
    doneAt: null,
    position: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sessions: [],
  };
}

function todoDetail(id: string): TodoItemDetail {
  return { ...todo(id), list: list(LIST_ID) };
}

function seedLists(lists: TodoList[]) {
  client.setQueryData<TodoList[]>(LISTS_KEY, lists);
}

function seedItems(items: TodoItem[]) {
  client.setQueryData<TodoItem[]>(ITEMS_KEY, items);
}

function isInvalidated(key: readonly unknown[]) {
  return client.getQueryCache().find({ queryKey: key, exact: true })?.state.isInvalidated === true;
}

beforeEach(() => {
  setSignOutActive(false);
  client = new QueryClient();
  for (const mock of Object.values(rpc)) {
    mock.mockReset();
  }
  errors.length = 0;
  notices.length = 0;
});
afterEach(() => {
  client.clear();
  bumpAuthEpoch();
  setSignOutActive(false);
});

describe('useTodoListMutations', () => {
  it('optimistically updates and rolls back a failed list update in the same account', async () => {
    seedLists([list('a')]);
    const reportFailure = vi.fn<(error: { message: string }) => void>();
    const { update } = useTodoListMutations(ORG_ID, reportFailure);
    const request = deferred<undefined>();
    rpc.listsUpdate.mockReturnValue(request.promise);

    const pending = update.mutateAsync({ id: 'a', name: 'Renamed' });
    await waitForCalls(rpc.listsUpdate);
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('a', { name: 'Renamed' })]);

    request.reject(new Error('update failed'));
    await expect(pending).rejects.toThrow('update failed');

    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('a')]);
    expect(reportFailure).toHaveBeenCalledTimes(1);
    expect(reportFailure.mock.calls[0]?.[0].message).toBe('update failed');
    expect(isInvalidated(LISTS_KEY)).toBe(true);
  });

  it('moves lists optimistically and invalidates on success in the same account', async () => {
    seedLists([list('a'), list('b')]);
    const { move } = useTodoListMutations(ORG_ID);
    const request = deferred<undefined>();
    rpc.listsMove.mockReturnValue(request.promise);

    const pending = move.mutateAsync({ id: 'a', beforeId: 'b' });
    await waitForCalls(rpc.listsMove);
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)?.map(row => row.id)).toEqual(['b', 'a']);

    request.resolve(undefined);
    await pending;

    expect(client.getQueryData<TodoList[]>(LISTS_KEY)?.map(row => row.id)).toEqual(['b', 'a']);
    expect(isInvalidated(LISTS_KEY)).toBe(true);
  });

  it('does not roll a previous account list update back into the next account cache', async () => {
    seedLists([list('a')]);
    const reportFailure = vi.fn<(error: { message: string }) => void>();
    const { update } = useTodoListMutations(ORG_ID, reportFailure);
    const request = deferred<undefined>();
    rpc.listsUpdate.mockReturnValue(request.promise);

    const pending = update.mutateAsync({ id: 'a', name: 'Renamed' });
    await waitForCalls(rpc.listsUpdate);

    bumpAuthEpoch();
    seedLists([list('b')]);
    request.reject(new Error('update failed'));
    await expect(pending).rejects.toThrow('update failed');

    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('b')]);
    expect(reportFailure).not.toHaveBeenCalled();
    expect(isInvalidated(LISTS_KEY)).toBe(false);
  });

  it('keeps the signed-out cache empty when a held list delete fails later', async () => {
    seedLists([list('a')]);
    const { remove } = useTodoListMutations(ORG_ID);
    const request = deferred<undefined>();
    rpc.listsDelete.mockReturnValue(request.promise);

    const pending = remove.mutateAsync({ id: 'a' });
    await waitForCalls(rpc.listsDelete);
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([]);

    setSignOutActive(true);
    bumpAuthEpoch();
    client.getQueryCache().clear();
    request.reject(new Error('delete failed'));
    await expect(pending).rejects.toThrow('delete failed');

    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toBeUndefined();
    expect(errors).toEqual([]);
    expect(isInvalidated(LISTS_KEY)).toBe(false);
  });

  it('skips a list optimistic write when sign-out is active before the mutation starts', async () => {
    seedLists([list('a')]);
    const cancelQueries = vi.spyOn(client, 'cancelQueries');
    const reportFailure = vi.fn<(error: { message: string }) => void>();
    const { update } = useTodoListMutations(ORG_ID, reportFailure);
    rpc.listsUpdate.mockResolvedValue(undefined);
    setSignOutActive(true);

    await update.mutateAsync({ id: 'a', name: 'Renamed' });
    bumpAuthEpoch();

    expect(cancelQueries).not.toHaveBeenCalled();
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('a')]);
    expect(reportFailure).not.toHaveBeenCalled();
    expect(isInvalidated(LISTS_KEY)).toBe(false);
  });

  it('skips a list optimistic write when sign-out lands while cancelQueries is pending', async () => {
    seedLists([list('a')]);
    const cancel = deferred<undefined>();
    const cancelQueries = vi.spyOn(client, 'cancelQueries').mockReturnValue(cancel.promise);
    const request = deferred<undefined>();
    rpc.listsUpdate.mockReturnValue(request.promise);
    const reportFailure = vi.fn<(error: { message: string }) => void>();
    const { update } = useTodoListMutations(ORG_ID, reportFailure);
    const setQueryData = vi.spyOn(client, 'setQueryData');

    const pending = update.mutateAsync({ id: 'a', name: 'Renamed' });
    await vi.waitFor(() => {
      expect(cancelQueries).toHaveBeenCalledTimes(1);
    });

    setSignOutActive(true);
    bumpAuthEpoch();
    client.getQueryCache().clear();
    cancel.resolve(undefined);
    await waitForCalls(rpc.listsUpdate);
    expect(setQueryData).not.toHaveBeenCalled();
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toBeUndefined();

    request.reject(new Error('update failed'));
    await expect(pending).rejects.toThrow('update failed');

    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toBeUndefined();
    expect(reportFailure).not.toHaveBeenCalled();
  });

  it('leaves a newer optimistic list update in place when an older mutation fails', async () => {
    seedLists([list('a')]);
    const reportFailure = vi.fn<(error: { message: string }) => void>();
    const { update } = useTodoListMutations(ORG_ID, reportFailure);
    const first = deferred<undefined>();
    const second = deferred<undefined>();
    rpc.listsUpdate.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const firstPending = update.mutateAsync({ id: 'a', name: 'First' });
    await waitForCalls(rpc.listsUpdate, 1);
    const secondPending = update.mutateAsync({ id: 'a', name: 'Second' });
    await waitForCalls(rpc.listsUpdate, 2);
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('a', { name: 'Second' })]);

    first.reject(new Error('first failed'));
    await expect(firstPending).rejects.toThrow('first failed');
    expect(reportFailure).toHaveBeenCalledTimes(1);
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('a', { name: 'Second' })]);

    second.reject(new Error('second failed'));
    await expect(secondPending).rejects.toThrow('second failed');
    expect(reportFailure).toHaveBeenCalledTimes(2);
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('a', { name: 'First' })]);
  });

  it('inserts a created list and invalidates in the same account', async () => {
    seedLists([list('a')]);
    const { create } = useTodoListMutations(ORG_ID);
    const created = list('created-a', { name: 'New list' });
    const request = deferred<TodoList>();
    rpc.listsCreate.mockReturnValue(request.promise);

    const pending = create.mutateAsync({ organizationId: ORG_ID, name: 'New list' });
    await waitForCalls(rpc.listsCreate);
    request.resolve(created);
    await pending;

    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('a'), created]);
    expect(isInvalidated(LISTS_KEY)).toBe(true);
  });

  it('reports a list creation failure and invalidates in the same account', async () => {
    seedLists([list('a')]);
    const reportFailure = vi.fn<(error: { message: string }) => void>();
    const { create } = useTodoListMutations(ORG_ID, reportFailure);
    rpc.listsCreate.mockRejectedValue(new Error('create failed'));

    await expect(create.mutateAsync({ organizationId: ORG_ID, name: 'New list' })).rejects.toThrow(
      'create failed'
    );

    expect(reportFailure).toHaveBeenCalledTimes(1);
    expect(reportFailure.mock.calls[0]?.[0].message).toBe('create failed');
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('a')]);
    expect(isInvalidated(LISTS_KEY)).toBe(true);
  });

  it('keeps a previous account list creation out of the next account cache', async () => {
    seedLists([list('a')]);
    const reportFailure = vi.fn<(error: { message: string }) => void>();
    const { create } = useTodoListMutations(ORG_ID, reportFailure);
    const request = deferred<TodoList>();
    rpc.listsCreate.mockReturnValue(request.promise);

    const pending = create.mutateAsync({ organizationId: ORG_ID, name: 'New list' });
    await waitForCalls(rpc.listsCreate);

    bumpAuthEpoch();
    seedLists([list('b')]);
    request.resolve(list('created-a', { name: 'New list' }));
    await pending;

    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('b')]);
    expect(reportFailure).not.toHaveBeenCalled();
    expect(isInvalidated(LISTS_KEY)).toBe(false);
  });

  it('drops a signed-out list creation failure without touching the cache', async () => {
    seedLists([list('a')]);
    const reportFailure = vi.fn<(error: { message: string }) => void>();
    const { create } = useTodoListMutations(ORG_ID, reportFailure);
    const request = deferred<TodoList>();
    rpc.listsCreate.mockReturnValue(request.promise);

    const pending = create.mutateAsync({ organizationId: ORG_ID, name: 'New list' });
    await waitForCalls(rpc.listsCreate);

    setSignOutActive(true);
    bumpAuthEpoch();
    client.getQueryCache().clear();
    request.reject(new Error('create failed'));
    await expect(pending).rejects.toThrow('create failed');

    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toBeUndefined();
    expect(reportFailure).not.toHaveBeenCalled();
    expect(isInvalidated(LISTS_KEY)).toBe(false);
  });

  it('rolls back and reports a failed list update when an aborted sign-out resumes the session', async () => {
    seedLists([list('a')]);
    const reportFailure = vi.fn<(error: { message: string }) => void>();
    const { update } = useTodoListMutations(ORG_ID, reportFailure);
    const request = deferred<undefined>();
    rpc.listsUpdate.mockReturnValue(request.promise);

    const pending = update.mutateAsync({ id: 'a', name: 'Renamed' });
    await waitForCalls(rpc.listsUpdate);
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('a', { name: 'Renamed' })]);

    setSignOutActive(true);
    request.reject(new Error('update failed'));
    await expect(pending).rejects.toThrow('update failed');
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('a', { name: 'Renamed' })]);
    expect(reportFailure).not.toHaveBeenCalled();
    expect(isInvalidated(LISTS_KEY)).toBe(false);

    setSignOutActive(false);
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('a')]);
    expect(reportFailure).toHaveBeenCalledTimes(1);
    expect(reportFailure.mock.calls[0]?.[0].message).toBe('update failed');
    expect(isInvalidated(LISTS_KEY)).toBe(true);
  });

  it('inserts a created list when an aborted sign-out resumes the session', async () => {
    seedLists([list('a')]);
    const { create } = useTodoListMutations(ORG_ID);
    const created = list('created-a', { name: 'New list' });
    const request = deferred<TodoList>();
    rpc.listsCreate.mockReturnValue(request.promise);

    const pending = create.mutateAsync({ organizationId: ORG_ID, name: 'New list' });
    await waitForCalls(rpc.listsCreate);
    setSignOutActive(true);
    request.resolve(created);
    await pending;
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('a')]);

    setSignOutActive(false);
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([list('a'), created]);
    expect(isInvalidated(LISTS_KEY)).toBe(true);
  });
});

describe('useTodoItemMutations', () => {
  it('updates both item caches and rolls both back on a same-account failure', async () => {
    const item = todo('a');
    const detail = todoDetail('a');
    seedItems([item, todo('b')]);
    client.setQueryData<TodoItemDetail>(detailKey('a'), detail);
    const { update } = useTodoItemMutations(LIST_ID);
    const request = deferred<undefined>();
    rpc.itemsUpdate.mockReturnValue(request.promise);

    const pending = update.mutateAsync({ id: 'a', title: 'Updated', done: true });
    await waitForCalls(rpc.itemsUpdate);
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.map(row => row.id)).toEqual(['b', 'a']);
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.[1]?.title).toBe('Updated');
    expect(client.getQueryData<TodoItemDetail>(detailKey('a'))?.title).toBe('Updated');

    request.reject(new Error('update failed'));
    await expect(pending).rejects.toThrow('update failed');

    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)).toEqual([item, todo('b')]);
    expect(client.getQueryData<TodoItemDetail>(detailKey('a'))).toEqual(detail);
    expect(errors).toEqual(['update failed']);
    expect(isInvalidated(ITEMS_KEY)).toBe(true);
  });

  it('skips both item update rollbacks when the account switched while the request ran', async () => {
    const item = todo('a');
    seedItems([item]);
    client.setQueryData<TodoItemDetail>(detailKey('a'), todoDetail('a'));
    const { update } = useTodoItemMutations(LIST_ID);
    const request = deferred<undefined>();
    rpc.itemsUpdate.mockReturnValue(request.promise);

    const pending = update.mutateAsync({ id: 'a', title: 'Updated' });
    await waitForCalls(rpc.itemsUpdate);

    bumpAuthEpoch();
    seedItems([todo('b')]);
    client.removeQueries({ queryKey: detailKey('a'), exact: true });
    request.reject(new Error('update failed'));
    await expect(pending).rejects.toThrow('update failed');

    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)).toEqual([todo('b')]);
    expect(client.getQueryData<TodoItemDetail>(detailKey('a'))).toBeUndefined();
    expect(errors).toEqual([]);
    expect(isInvalidated(ITEMS_KEY)).toBe(false);
  });

  it('skips the item optimistic writes when sign-out lands during cancelQueries', async () => {
    const item = todo('a');
    seedItems([item]);
    client.setQueryData<TodoItemDetail>(detailKey('a'), todoDetail('a'));
    const cancel = deferred<undefined>();
    const cancelQueries = vi.spyOn(client, 'cancelQueries').mockReturnValue(cancel.promise);
    const request = deferred<undefined>();
    rpc.itemsUpdate.mockReturnValue(request.promise);
    const { update } = useTodoItemMutations(LIST_ID);
    const setQueryData = vi.spyOn(client, 'setQueryData');

    const pending = update.mutateAsync({ id: 'a', title: 'Updated' });
    await vi.waitFor(() => {
      expect(cancelQueries).toHaveBeenCalledTimes(1);
    });

    setSignOutActive(true);
    bumpAuthEpoch();
    client.getQueryCache().clear();
    cancel.resolve(undefined);
    await waitForCalls(rpc.itemsUpdate);
    expect(setQueryData).not.toHaveBeenCalled();
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)).toBeUndefined();
    expect(client.getQueryData<TodoItemDetail>(detailKey('a'))).toBeUndefined();

    request.reject(new Error('update failed'));
    await expect(pending).rejects.toThrow('update failed');

    expect(errors).toEqual([]);
  });

  it('rolls back both item caches when an aborted sign-out resumes the session', async () => {
    const item = todo('a');
    seedItems([item]);
    client.setQueryData<TodoItemDetail>(detailKey('a'), todoDetail('a'));
    const { update } = useTodoItemMutations(LIST_ID);
    const request = deferred<undefined>();
    rpc.itemsUpdate.mockReturnValue(request.promise);

    const pending = update.mutateAsync({ id: 'a', title: 'Updated' });
    await waitForCalls(rpc.itemsUpdate);
    setSignOutActive(true);
    request.reject(new Error('update failed'));
    await expect(pending).rejects.toThrow('update failed');
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.[0]?.title).toBe('Updated');
    expect(client.getQueryData<TodoItemDetail>(detailKey('a'))?.title).toBe('Updated');
    expect(errors).toEqual([]);
    expect(isInvalidated(ITEMS_KEY)).toBe(false);

    setSignOutActive(false);
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)).toEqual([item]);
    expect(client.getQueryData<TodoItemDetail>(detailKey('a'))).toEqual(todoDetail('a'));
    expect(errors).toEqual(['update failed']);
    expect(isInvalidated(ITEMS_KEY)).toBe(true);
  });

  it('keeps an item optimistic create out of the next account cache on failure', async () => {
    seedItems([todo('a')]);
    const { create } = useTodoItemMutations(LIST_ID);
    const request = deferred<TodoItem>();
    rpc.itemsCreate.mockReturnValue(request.promise);

    const pending = create.mutateAsync({ listId: LIST_ID, title: 'New' });
    await waitForCalls(rpc.itemsCreate);
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.length).toBe(2);

    bumpAuthEpoch();
    seedItems([todo('b')]);
    request.reject(new Error('create failed'));
    await expect(pending).rejects.toThrow('create failed');

    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)).toEqual([todo('b')]);
    expect(errors).toEqual([]);
    expect(isInvalidated(ITEMS_KEY)).toBe(false);
  });

  it('moves items optimistically and invalidates on success in the same account', async () => {
    seedItems([todo('a'), todo('b')]);
    const { move } = useTodoItemMutations(LIST_ID);
    const request = deferred<undefined>();
    rpc.itemsMove.mockReturnValue(request.promise);

    const pending = move.mutateAsync({ id: 'a', beforeId: 'b' });
    await waitForCalls(rpc.itemsMove);
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.map(row => row.id)).toEqual(['b', 'a']);

    request.resolve(undefined);
    await pending;

    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.map(row => row.id)).toEqual(['b', 'a']);
    expect(isInvalidated(ITEMS_KEY)).toBe(true);
  });

  it.each(['linkSession', 'unlinkSession'] as const)(
    'reports a same-account %s failure and invalidates',
    async operation => {
      seedItems([todo('a')]);
      const mutations = useTodoItemMutations(LIST_ID);
      const rpcFn = operation === 'linkSession' ? rpc.itemsLinkSession : rpc.itemsUnlinkSession;
      rpcFn.mockRejectedValue(new Error('session failed'));

      const pending =
        operation === 'linkSession'
          ? mutations.linkSession.mutateAsync({ id: 'a', sessionId: 's1', origin: 'linked' })
          : mutations.unlinkSession.mutateAsync({ id: 'a', sessionId: 's1' });
      await expect(pending).rejects.toThrow('session failed');

      expect(errors).toEqual(['session failed']);
      expect(isInvalidated(ITEMS_KEY)).toBe(true);
    }
  );

  it.each([
    { operation: 'linkSession', stale: 'signOut' },
    { operation: 'unlinkSession', stale: 'switchAccount' },
  ] as const)('drops a stale %s failure after %s', async ({ operation, stale }) => {
    seedItems([todo('a')]);
    const mutations = useTodoItemMutations(LIST_ID);
    const rpcFn = operation === 'linkSession' ? rpc.itemsLinkSession : rpc.itemsUnlinkSession;
    const request = deferred<undefined>();
    rpcFn.mockReturnValue(request.promise);

    const pending =
      operation === 'linkSession'
        ? mutations.linkSession.mutateAsync({ id: 'a', sessionId: 's1', origin: 'linked' })
        : mutations.unlinkSession.mutateAsync({ id: 'a', sessionId: 's1' });
    await waitForCalls(rpcFn);

    if (stale === 'signOut') {
      setSignOutActive(true);
      bumpAuthEpoch();
      client.getQueryCache().clear();
    } else {
      bumpAuthEpoch();
      seedItems([todo('b')]);
    }
    request.reject(new Error('session failed'));
    await expect(pending).rejects.toThrow('session failed');

    expect(errors).toEqual([]);
    expect(isInvalidated(ITEMS_KEY)).toBe(false);
    if (stale === 'signOut') {
      expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)).toBeUndefined();
    } else {
      expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)).toEqual([todo('b')]);
    }
  });
});
