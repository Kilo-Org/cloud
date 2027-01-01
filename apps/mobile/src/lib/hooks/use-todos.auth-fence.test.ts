/* eslint-disable max-lines -- list and item mutation suites share one mocked query client harness. */
import type * as ReactQuery from '@tanstack/react-query';
import type * as React from 'react';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { type TodoItem, type TodoList } from '@/lib/todos/todo-types';

import { useTodoItemMutations, useTodoListMutations } from './use-todos';

const { LIST_ID, PATH_FILTER, LISTS_KEY, ITEMS_KEY, errors, announcements, toastMock } = vi.hoisted(
  () => {
    const listId = 'list-1';
    const errorLog: string[] = [];
    const announcementLog: string[] = [];
    const toast = Object.assign(() => undefined, {
      error: (message: string) => {
        errorLog.push(message);
      },
    });
    return {
      LIST_ID: listId,
      PATH_FILTER: { queryKey: [['todos']] },
      LISTS_KEY: [['todos', 'lists', 'list'], { organizationId: null, includeArchived: true }],
      ITEMS_KEY: [['todos', 'items', 'list'], { listId }],
      errors: errorLog,
      announcements: announcementLog,
      toastMock: toast,
    };
  }
);

let client = new QueryClient();

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof React>('react');
  return {
    ...actual,
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useMemo: <T>(factory: () => T) => factory(),
  };
});
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQueryClient: () => client,
    // Expose the mutation options object so tests can drive its lifecycle.
    useMutation: (options: unknown) => options,
  };
});
vi.mock('@/lib/trpc', () => {
  const mutationOptions = (options: unknown) => options;
  return {
    useTRPC: () => ({
      todos: {
        pathFilter: () => PATH_FILTER,
        lists: {
          list: {
            queryKey: () => LISTS_KEY,
            queryOptions: () => ({ queryKey: LISTS_KEY }),
            pathFilter: () => ({ queryKey: [['todos', 'lists', 'list']] }),
          },
          create: { mutationOptions },
          update: { mutationOptions },
          move: { mutationOptions },
          delete: { mutationOptions },
        },
        items: {
          list: {
            queryKey: () => ITEMS_KEY,
            queryOptions: () => ({ queryKey: ITEMS_KEY }),
            pathFilter: () => ({ queryKey: [['todos', 'items', 'list']] }),
          },
          create: { mutationOptions },
          update: { mutationOptions },
          get: { queryKey: ({ id }: { id: string }) => [['todos', 'items', 'get'], { id }] },
          upNext: { pathFilter: () => ({ queryKey: [['todos', 'items', 'upNext']] }) },
          forSession: {
            queryKey: ({ sessionId }: { sessionId: string }) => [
              ['todos', 'items', 'forSession'],
              { sessionId },
            ],
            pathFilter: () => ({ queryKey: [['todos', 'items', 'forSession']] }),
          },
          candidatesForSession: {
            pathFilter: () => ({ queryKey: [['todos', 'items', 'candidatesForSession']] }),
          },
          sessionCandidates: {
            pathFilter: () => ({ queryKey: [['todos', 'items', 'sessionCandidates']] }),
          },
          move: { mutationOptions },
          linkSession: { mutationOptions },
          unlinkSession: { mutationOptions },
        },
      },
    }),
    trpcClient: { todos: { items: { delete: { mutate: vi.fn() } } } },
  };
});
vi.mock('sonner-native', () => ({ toast: toastMock }));
vi.mock('react-native', () => ({
  AccessibilityInfo: {
    announceForAccessibility: (message: string) => {
      announcements.push(message);
    },
  },
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

type MutationLifecycle = {
  onMutate?: (input: unknown) => unknown;
  onError?: (error: { message: string }, input: unknown, context: unknown) => unknown;
  onSuccess?: (data: unknown, input: unknown, context: unknown) => unknown;
  onSettled?: (
    ...args: [data: unknown, error: unknown, input: unknown, context: unknown]
  ) => unknown;
};

function lifecycle(mutation: unknown): MutationLifecycle {
  return mutation as MutationLifecycle;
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

function list(id: string): TodoList {
  return { id, name: id, archivedAt: null } as unknown as TodoList;
}

function detailKey(id: string) {
  return [['todos', 'items', 'get'], { id }];
}

function isInvalidated(queryKey: readonly unknown[]) {
  return client.getQueryCache().find({ queryKey, exact: true })?.state.isInvalidated;
}

function signOutOnCancel(call: number) {
  let calls = 0;
  return vi.spyOn(client, 'cancelQueries').mockImplementation(() => {
    calls += 1;
    if (calls === call) {
      setSignOutActive(true);
    }
    return Promise.resolve();
  });
}

beforeEach(() => {
  setSignOutActive(false);
  client = new QueryClient();
  errors.length = 0;
  announcements.length = 0;
});
afterEach(() => {
  client.clear();
  setSignOutActive(false);
});

describe('todo mutation auth-session fence', () => {
  it('does not roll the item list back into a cleared cache after sign-out', async () => {
    const item = todo('todo-1');
    client.setQueryData<TodoItem[]>(ITEMS_KEY, [item]);
    const { update } = useTodoItemMutations(LIST_ID);
    const mutation = lifecycle(update);
    const input = { id: item.id, title: 'changed' };

    const context = await mutation.onMutate?.(input);
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.[0]?.title).toBe('changed');

    setSignOutActive(true);
    client.clear();
    await mutation.onError?.({ message: 'failed' }, input, context);

    expect(client.getQueryData(ITEMS_KEY)).toBeUndefined();
    expect(errors).toEqual([]);
    expect(announcements).toEqual([]);
  });

  it('does not roll the list cache back into a cleared cache after sign-out', async () => {
    const existing = list('list-1');
    client.setQueryData<TodoList[]>(LISTS_KEY, [existing]);
    const { update } = useTodoListMutations(null);
    const mutation = lifecycle(update);
    const input = { id: existing.id, name: 'changed' };

    const context = await mutation.onMutate?.(input);
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)?.[0]?.name).toBe('changed');

    setSignOutActive(true);
    client.clear();
    await mutation.onError?.({ message: 'failed' }, input, context);

    expect(client.getQueryData(LISTS_KEY)).toBeUndefined();
    expect(errors).toEqual([]);
  });

  it('does not roll the list cache back after an account switch', async () => {
    const existing = list('list-2');
    client.setQueryData<TodoList[]>(LISTS_KEY, [existing]);
    const { update } = useTodoListMutations(null);
    const mutation = lifecycle(update);
    const input = { id: existing.id, name: 'changed' };

    const context = await mutation.onMutate?.(input);
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)?.[0]?.name).toBe('changed');

    bumpAuthEpoch();
    client.clear();
    await mutation.onError?.({ message: 'failed' }, input, context);

    expect(client.getQueryData(LISTS_KEY)).toBeUndefined();
    expect(errors).toEqual([]);
  });

  it('does not roll the item list back after an account switch', async () => {
    const item = todo('todo-2');
    client.setQueryData<TodoItem[]>(ITEMS_KEY, [item]);
    const { update } = useTodoItemMutations(LIST_ID);
    const mutation = lifecycle(update);
    const input = { id: item.id, title: 'changed' };

    const context = await mutation.onMutate?.(input);
    bumpAuthEpoch();
    client.clear();
    await mutation.onError?.({ message: 'failed' }, input, context);

    expect(client.getQueryData(ITEMS_KEY)).toBeUndefined();
    expect(errors).toEqual([]);
  });

  it('keeps the latest optimistic item update when an older mutation fails', async () => {
    const item = todo('todo-3');
    client.setQueryData<TodoItem[]>(ITEMS_KEY, [item]);
    const { update } = useTodoItemMutations(LIST_ID);
    const mutation = lifecycle(update);
    const firstInput = { id: item.id, title: 'first' };
    const secondInput = { id: item.id, title: 'second' };

    const firstContext = await mutation.onMutate?.(firstInput);
    await mutation.onMutate?.(secondInput);
    await mutation.onError?.({ message: 'failed' }, firstInput, firstContext);

    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.[0]?.title).toBe('second');
  });

  it('skips the optimistic item and detail writes when sign-out lands during detail cancellation', async () => {
    const item = todo('todo-4');
    const key = detailKey(item.id);
    client.setQueryData<TodoItem[]>(ITEMS_KEY, [item]);
    client.setQueryData(key, item);
    const cancel = signOutOnCancel(1);
    const { update } = useTodoItemMutations(LIST_ID);
    const mutation = lifecycle(update);

    const context = await mutation.onMutate?.({ id: item.id, title: 'changed' });

    cancel.mockRestore();
    expect(client.getQueryData<TodoItem>(key)?.title).toBe('todo-4');
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.[0]?.title).toBe('todo-4');
    await mutation.onError?.({ message: 'failed' }, { id: item.id, title: 'changed' }, context);
    expect(client.getQueryData<TodoItem>(key)?.title).toBe('todo-4');
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.[0]?.title).toBe('todo-4');
    expect(errors).toEqual([]);
  });

  it('skips the optimistic item-list write when sign-out lands during its cancellation', async () => {
    const item = todo('todo-8');
    const key = detailKey(item.id);
    client.setQueryData<TodoItem[]>(ITEMS_KEY, [item]);
    client.setQueryData(key, item);
    const cancel = signOutOnCancel(2);
    const { update } = useTodoItemMutations(LIST_ID);
    const mutation = lifecycle(update);
    const input = { id: item.id, title: 'changed' };

    const context = await mutation.onMutate?.(input);

    cancel.mockRestore();
    expect(client.getQueryData<TodoItem>(key)?.title).toBe('changed');
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.[0]?.title).toBe('todo-8');
    await mutation.onError?.({ message: 'failed' }, input, context);
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.[0]?.title).toBe('todo-8');
    expect(errors).toEqual([]);
  });

  it('skips the optimistic list write when sign-out lands during cancellation', async () => {
    const existing = list('list-4');
    client.setQueryData<TodoList[]>(LISTS_KEY, [existing]);
    const cancel = signOutOnCancel(1);
    const { update } = useTodoListMutations(null);
    const mutation = lifecycle(update);
    const input = { id: existing.id, name: 'changed' };

    const context = await mutation.onMutate?.(input);

    cancel.mockRestore();
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)?.[0]?.name).toBe('list-4');
    await mutation.onError?.({ message: 'failed' }, input, context);
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)?.[0]?.name).toBe('list-4');
    expect(errors).toEqual([]);
  });

  it('does not roll the item detail back after an account switch', async () => {
    const item = todo('todo-5');
    const key = detailKey(item.id);
    client.setQueryData(key, item);
    const { update } = useTodoItemMutations(LIST_ID);
    const mutation = lifecycle(update);
    const input = { id: item.id, title: 'changed' };

    const context = await mutation.onMutate?.(input);
    expect(client.getQueryData<TodoItem>(key)?.title).toBe('changed');

    bumpAuthEpoch();
    client.clear();
    await mutation.onError?.({ message: 'failed' }, input, context);

    expect(client.getQueryData(key)).toBeUndefined();
    expect(errors).toEqual([]);
  });

  it('does not seed a created list after sign-out', async () => {
    const { create } = useTodoListMutations(null);
    const mutation = lifecycle(create);
    const created = list('list-new');

    const context = await mutation.onMutate?.(undefined);
    setSignOutActive(true);
    client.clear();
    await mutation.onSuccess?.(created, undefined, context);

    expect(client.getQueryData(LISTS_KEY)).toBeUndefined();
  });

  it('suppresses reconcile failure reporting and invalidation after sign-out', async () => {
    const item = todo('todo-6');
    client.setQueryData<TodoItem[]>(ITEMS_KEY, [item]);
    const { linkSession } = useTodoItemMutations(LIST_ID);
    const mutation = lifecycle(linkSession);
    const input = { id: item.id, sessionId: 'session-1' };

    const context = await mutation.onMutate?.(input);
    setSignOutActive(true);
    await mutation.onError?.({ message: 'failed' }, input, context);
    await mutation.onSettled?.(undefined, new Error('failed'), input, context);

    expect(errors).toEqual([]);
    expect(isInvalidated(ITEMS_KEY)).toBe(false);
  });

  it('preserves same-account optimistic rollback, reporting, and invalidation', async () => {
    const item = todo('todo-7');
    client.setQueryData<TodoItem[]>(ITEMS_KEY, [item]);
    const { update } = useTodoItemMutations(LIST_ID);
    const mutation = lifecycle(update);
    const input = { id: item.id, title: 'changed' };

    const context = await mutation.onMutate?.(input);
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.[0]?.title).toBe('changed');

    await mutation.onError?.({ message: 'failed' }, input, context);
    expect(client.getQueryData<TodoItem[]>(ITEMS_KEY)?.[0]?.title).toBe('todo-7');
    expect(errors).toEqual(['common.somethingWentWrong']);
    expect(announcements).toEqual(['common.somethingWentWrong']);

    await mutation.onSettled?.(undefined, new Error('failed'), input, context);
    expect(isInvalidated(ITEMS_KEY)).toBe(true);
  });

  it('preserves same-account list creation seeding and invalidation', async () => {
    const { create } = useTodoListMutations(null);
    const mutation = lifecycle(create);
    const created = list('list-new');

    const context = await mutation.onMutate?.(undefined);
    mutation.onSuccess?.(created, undefined, context);
    expect(client.getQueryData<TodoList[]>(LISTS_KEY)).toEqual([created]);

    await mutation.onSettled?.(created, undefined, undefined, context);
    expect(isInvalidated(LISTS_KEY)).toBe(true);
  });
});
