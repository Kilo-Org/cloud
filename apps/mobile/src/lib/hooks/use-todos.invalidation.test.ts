/* eslint-disable max-lines -- list and item mutation invalidation suites share one mocked query client harness. */
import type * as ReactQuery from '@tanstack/react-query';
import type * as React from 'react';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { type TodoItem, type TodoLinkedSession, type TodoList } from '@/lib/todos/todo-types';

import { useTodoItemMutations, useTodoListMutations } from './use-todos';

const { deleteTodo, errors } = vi.hoisted(() => {
  const errorLog: string[] = [];
  return {
    deleteTodo: vi.fn(),
    errors: errorLog,
  };
});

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
    useMutation: (options: unknown) => options,
  };
});
vi.mock('@/lib/trpc', () => {
  const mutationOptions = (options: unknown) => options;
  const pathFilter =
    (...path: string[]) =>
    () => ({ queryKey: [path] });
  const queryKey =
    (...path: string[]) =>
    (input: unknown) => [path, input];
  return {
    useTRPC: () => ({
      todos: {
        pathFilter: () => ({ queryKey: [['todos']] }),
        lists: {
          list: {
            queryKey: queryKey('todos', 'lists', 'list'),
            pathFilter: pathFilter('todos', 'lists', 'list'),
          },
          create: { mutationOptions },
          update: { mutationOptions },
          move: { mutationOptions },
          delete: { mutationOptions },
        },
        items: {
          list: {
            queryKey: queryKey('todos', 'items', 'list'),
            pathFilter: pathFilter('todos', 'items', 'list'),
          },
          get: {
            queryKey: queryKey('todos', 'items', 'get'),
            pathFilter: pathFilter('todos', 'items', 'get'),
          },
          upNext: {
            queryKey: queryKey('todos', 'items', 'upNext'),
            pathFilter: pathFilter('todos', 'items', 'upNext'),
          },
          forSession: {
            queryKey: queryKey('todos', 'items', 'forSession'),
            pathFilter: pathFilter('todos', 'items', 'forSession'),
          },
          candidatesForSession: {
            queryKey: queryKey('todos', 'items', 'candidatesForSession'),
            pathFilter: pathFilter('todos', 'items', 'candidatesForSession'),
          },
          sessionCandidates: {
            pathFilter: pathFilter('todos', 'items', 'sessionCandidates'),
          },
          create: { mutationOptions },
          update: { mutationOptions },
          move: { mutationOptions },
          linkSession: { mutationOptions },
          unlinkSession: { mutationOptions },
        },
      },
    }),
    trpcClient: { todos: { items: { delete: { mutate: deleteTodo } } } },
  };
});
vi.mock('sonner-native', () => ({
  toast: Object.assign(() => undefined, {
    error: (message: string) => errors.push(message),
  }),
}));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

let client = new QueryClient();

type MutationLifecycle = {
  onMutate?: (input: unknown) => unknown;
  onSettled?: (
    ...args: [data: unknown, error: unknown, input: unknown, context: unknown]
  ) => unknown;
};

function lifecycle(mutation: unknown): MutationLifecycle {
  return mutation as MutationLifecycle;
}

async function settle(mutation: unknown, input: unknown): Promise<void> {
  const entry = lifecycle(mutation);
  const context = await entry.onMutate?.(input);
  await entry.onSettled?.(undefined, undefined, input, context);
}

const listsKey = (organizationId: string | null) => [
  ['todos', 'lists', 'list'],
  { organizationId, includeArchived: true },
];
const activeListsKey = (organizationId: string | null) => [
  ['todos', 'lists', 'list'],
  { organizationId, includeArchived: false },
];
const defaultListsKey = (organizationId: string | null) => [
  ['todos', 'lists', 'list'],
  { organizationId },
];
const itemsKey = (listId: string) => [['todos', 'items', 'list'], { listId }];
const itemKey = (id: string) => [['todos', 'items', 'get'], { id }];
const upNextKey = (organizationId: string | null) => [
  ['todos', 'items', 'upNext'],
  { organizationId, limit: 3 },
];
const sessionKey = (sessionId: string) => [['todos', 'items', 'forSession'], { sessionId }];
const candidatesKey = (sessionId: string) => [
  ['todos', 'items', 'candidatesForSession'],
  { sessionId },
];
const sessionCandidatesKey = [['todos', 'items', 'sessionCandidates']];

function list(id: string, overrides: Partial<TodoList> = {}): TodoList {
  return {
    id,
    organizationId: 'org-1',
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
    totalCount: 0,
    ...overrides,
  };
}

function todo(id: string, listId = 'list-1', sessionIds: readonly string[] = []): TodoItem {
  return {
    id,
    listId,
    title: id,
    notes: null,
    doneAt: null,
    position: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sessions: sessionIds.map((sessionId): TodoLinkedSession => ({
      sessionId,
      title: null,
      status: null,
      prUrl: null,
      prVerified: false,
      lastActivityAt: null,
      origin: 'linked',
      linkedAt: '2026-01-01T00:00:00.000Z',
    })),
  };
}

function isInvalidated(key: readonly unknown[]) {
  return client.getQueryCache().find({ queryKey: key, exact: true })?.state.isInvalidated;
}

function seedQueries() {
  client.setQueryData(listsKey('org-1'), []);
  client.setQueryData(listsKey('org-2'), []);
  client.setQueryData(itemsKey('list-1'), [todo('item-1')]);
  client.setQueryData(itemsKey('list-2'), [todo('item-2', 'list-2')]);
  client.setQueryData(itemsKey('list-old'), [todo('item-old', 'list-old')]);
  client.setQueryData(itemKey('item-1'), todo('item-1'));
  client.setQueryData(itemKey('item-2'), todo('item-2', 'list-2'));
  client.setQueryData(itemKey('item-old'), todo('item-old', 'list-old'));
  client.setQueryData(upNextKey('org-1'), []);
  client.setQueryData(sessionKey('session-1'), null);
  client.setQueryData(sessionKey('session-2'), null);
  client.setQueryData(candidatesKey('session-1'), []);
  client.setQueryData(sessionCandidatesKey, []);
}

beforeEach(() => {
  setSignOutActive(false);
  client = new QueryClient();
  deleteTodo.mockReset().mockResolvedValue(undefined);
  errors.length = 0;
});
afterEach(() => {
  client.clear();
  setSignOutActive(false);
  vi.useRealTimers();
});

describe('todo list mutation invalidation scopes', () => {
  it('refreshes only the organization lists after lists.create', async () => {
    seedQueries();
    client.setQueryData(activeListsKey('org-1'), []);
    client.setQueryData(defaultListsKey('org-1'), []);
    client.setQueryData(activeListsKey('org-2'), []);
    client.setQueryData(defaultListsKey('org-2'), []);
    const { create } = useTodoListMutations('org-1');

    await settle(create, { organizationId: 'org-1', name: 'New list' });

    expect(isInvalidated(listsKey('org-1'))).toBe(true);
    expect(isInvalidated(activeListsKey('org-1'))).toBe(true);
    expect(isInvalidated(defaultListsKey('org-1'))).toBe(true);
    expect(isInvalidated(listsKey('org-2'))).toBe(false);
    expect(isInvalidated(activeListsKey('org-2'))).toBe(false);
    expect(isInvalidated(defaultListsKey('org-2'))).toBe(false);
    expect(isInvalidated(itemsKey('list-1'))).toBe(false);
    expect(isInvalidated(itemKey('item-1'))).toBe(false);
    expect(isInvalidated(upNextKey('org-1'))).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(false);
    expect(isInvalidated(candidatesKey('session-1'))).toBe(false);
    expect(isInvalidated(sessionCandidatesKey)).toBe(false);
  });

  it('refreshes list order, up next, and candidates after lists.move', async () => {
    seedQueries();
    const { move } = useTodoListMutations('org-1');

    await settle(move, { id: 'list-1' });

    expect(isInvalidated(listsKey('org-1'))).toBe(true);
    expect(isInvalidated(listsKey('org-2'))).toBe(false);
    expect(isInvalidated(upNextKey('org-1'))).toBe(true);
    expect(isInvalidated(candidatesKey('session-1'))).toBe(true);
    expect(isInvalidated(sessionCandidatesKey)).toBe(false);
    expect(isInvalidated(itemsKey('list-1'))).toBe(false);
    expect(isInvalidated(itemKey('item-1'))).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(false);
  });

  it('refreshes session and summary views when a list name changes', async () => {
    seedQueries();
    const { update } = useTodoListMutations('org-1');

    await settle(update, { id: 'list-1', name: 'Renamed' });

    expect(isInvalidated(listsKey('org-1'))).toBe(true);
    expect(isInvalidated(listsKey('org-2'))).toBe(false);
    expect(isInvalidated(upNextKey('org-1'))).toBe(true);
    expect(isInvalidated(candidatesKey('session-1'))).toBe(true);
    expect(isInvalidated(sessionCandidatesKey)).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(true);
    expect(isInvalidated(itemsKey('list-1'))).toBe(false);
    expect(isInvalidated(itemKey('item-1'))).toBe(false);
  });

  it.each([true, false])(
    'refreshes up next and candidates when a list is archived=%s',
    async archived => {
      seedQueries();
      const { update } = useTodoListMutations('org-1');

      await settle(update, { id: 'list-1', archived });

      expect(isInvalidated(listsKey('org-1'))).toBe(true);
      expect(isInvalidated(listsKey('org-2'))).toBe(false);
      expect(isInvalidated(upNextKey('org-1'))).toBe(true);
      expect(isInvalidated(candidatesKey('session-1'))).toBe(true);
      expect(isInvalidated(sessionCandidatesKey)).toBe(false);
      expect(isInvalidated(sessionKey('session-1'))).toBe(false);
      expect(isInvalidated(itemsKey('list-1'))).toBe(false);
      expect(isInvalidated(itemKey('item-1'))).toBe(false);
    }
  );

  it('refreshes up next when list start defaults change without touching sessions or candidates', async () => {
    seedQueries();
    client.setQueryData(listsKey('org-1'), [
      list('list-1', {
        name: 'Saved name',
        emoji: 'x',
        gitUrl: 'kilo-org/cloud',
        mode: 'code',
        model: 'model-0',
        variant: null,
      }),
    ]);
    const { update } = useTodoListMutations('org-1');

    await settle(update, {
      id: 'list-1',
      name: 'Saved name',
      emoji: 'x',
      gitUrl: 'kilo-org/cloud',
      mode: 'code',
      model: 'model-1',
      variant: 'high',
    });

    expect(isInvalidated(listsKey('org-1'))).toBe(true);
    expect(isInvalidated(listsKey('org-2'))).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(false);
    expect(isInvalidated(upNextKey('org-1'))).toBe(true);
    expect(isInvalidated(candidatesKey('session-1'))).toBe(false);
    expect(isInvalidated(sessionCandidatesKey)).toBe(false);
    expect(isInvalidated(itemsKey('list-1'))).toBe(false);
  });

  it('leaves up next fresh when submitted start defaults match the cached list', async () => {
    seedQueries();
    client.setQueryData(listsKey('org-1'), [
      list('list-1', {
        gitUrl: 'kilo-org/cloud',
        mode: 'code',
        model: 'model-1',
        variant: 'high',
      }),
    ]);
    const { update } = useTodoListMutations('org-1');

    await settle(update, {
      id: 'list-1',
      gitUrl: 'kilo-org/cloud',
      mode: 'code',
      model: 'model-1',
      variant: 'high',
    });

    expect(isInvalidated(listsKey('org-1'))).toBe(true);
    expect(isInvalidated(upNextKey('org-1'))).toBe(false);
    expect(isInvalidated(candidatesKey('session-1'))).toBe(false);
    expect(isInvalidated(sessionCandidatesKey)).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(false);
  });

  it('conservatively refreshes up next when the previous list data is unavailable', async () => {
    seedQueries();
    const { update } = useTodoListMutations('org-1');

    await settle(update, { id: 'list-1', mode: 'code' });

    expect(isInvalidated(listsKey('org-1'))).toBe(true);
    expect(isInvalidated(upNextKey('org-1'))).toBe(true);
    expect(isInvalidated(candidatesKey('session-1'))).toBe(false);
    expect(isInvalidated(sessionCandidatesKey)).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(false);
  });

  it('refreshes up next when only gitUrl changes', async () => {
    seedQueries();
    client.setQueryData(listsKey('org-1'), [list('list-1', { gitUrl: 'kilo-org/old' })]);
    const { update } = useTodoListMutations('org-1');

    await settle(update, { id: 'list-1', gitUrl: 'kilo-org/cloud' });

    expect(isInvalidated(listsKey('org-1'))).toBe(true);
    expect(isInvalidated(upNextKey('org-1'))).toBe(true);
    expect(isInvalidated(candidatesKey('session-1'))).toBe(true);
    expect(isInvalidated(sessionCandidatesKey)).toBe(true);
    expect(isInvalidated(sessionKey('session-1'))).toBe(false);
  });

  it('refreshes candidates when gitUrl differs from the cached list', async () => {
    seedQueries();
    client.setQueryData(listsKey('org-1'), [list('list-1', { name: 'Saved name' })]);
    const { update } = useTodoListMutations('org-1');

    await settle(update, {
      id: 'list-1',
      name: 'Saved name',
      emoji: null,
      gitUrl: 'kilo-org/cloud',
      mode: null,
      model: null,
      variant: null,
    });

    expect(isInvalidated(listsKey('org-1'))).toBe(true);
    expect(isInvalidated(candidatesKey('session-1'))).toBe(true);
    expect(isInvalidated(sessionCandidatesKey)).toBe(true);
    expect(isInvalidated(upNextKey('org-1'))).toBe(true);
    expect(isInvalidated(sessionKey('session-1'))).toBe(false);
  });

  it('refreshes up next for emoji changes without touching candidates or sessions', async () => {
    seedQueries();
    const { update } = useTodoListMutations('org-1');

    await settle(update, { id: 'list-1', emoji: 'x' });

    expect(isInvalidated(listsKey('org-1'))).toBe(true);
    expect(isInvalidated(upNextKey('org-1'))).toBe(true);
    expect(isInvalidated(candidatesKey('session-1'))).toBe(false);
    expect(isInvalidated(sessionCandidatesKey)).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(false);
    expect(isInvalidated(itemsKey('list-1'))).toBe(false);
  });

  it('scopes deleted list items to the deleted list', async () => {
    seedQueries();
    const { remove } = useTodoListMutations('org-1');

    await settle(remove, { id: 'list-1' });

    expect(isInvalidated(listsKey('org-1'))).toBe(true);
    expect(isInvalidated(listsKey('org-2'))).toBe(false);
    expect(isInvalidated(itemsKey('list-1'))).toBe(true);
    expect(isInvalidated(itemsKey('list-2'))).toBe(false);
    expect(isInvalidated(upNextKey('org-1'))).toBe(true);
    expect(isInvalidated(candidatesKey('session-1'))).toBe(true);
    expect(isInvalidated(sessionCandidatesKey)).toBe(false);
    expect(isInvalidated(itemKey('item-1'))).toBe(false);
  });
});

describe('todo item mutation invalidation scopes', () => {
  it('refreshes only the created item list and summary queries after items.create', async () => {
    seedQueries();
    const { create } = useTodoItemMutations('list-1');

    await settle(create, { listId: 'list-1', title: 'New to-do' });

    expect(isInvalidated(itemsKey('list-1'))).toBe(true);
    expect(isInvalidated(itemsKey('list-2'))).toBe(false);
    expect(isInvalidated(itemKey('item-1'))).toBe(false);
    expect(isInvalidated(itemKey('item-2'))).toBe(false);
    expect(isInvalidated(upNextKey('org-1'))).toBe(true);
    expect(isInvalidated(candidatesKey('session-1'))).toBe(true);
    expect(isInvalidated(sessionCandidatesKey)).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(false);
  });

  it('refreshes list counts only when items.update changes done', async () => {
    seedQueries();
    const { update } = useTodoItemMutations('list-1');

    await settle(update, { id: 'item-1', title: 'Renamed' });

    expect(isInvalidated(itemsKey('list-1'))).toBe(true);
    expect(isInvalidated(itemsKey('list-2'))).toBe(false);
    expect(isInvalidated(itemKey('item-1'))).toBe(true);
    expect(isInvalidated(itemKey('item-2'))).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(true);
    expect(isInvalidated(listsKey('org-1'))).toBe(false);
    expect(isInvalidated(listsKey('org-2'))).toBe(false);

    client.clear();
    seedQueries();
    await settle(update, { id: 'item-1', done: true });

    expect(isInvalidated(itemsKey('list-1'))).toBe(true);
    expect(isInvalidated(itemKey('item-1'))).toBe(true);
    expect(isInvalidated(listsKey('org-1'))).toBe(true);
    expect(isInvalidated(sessionKey('session-1'))).toBe(false);
  });

  it('refreshes the item, its list, and up next when items.update changes notes', async () => {
    seedQueries();
    const { update } = useTodoItemMutations('list-1');

    await settle(update, { id: 'item-1', notes: 'More detail' });

    expect(isInvalidated(itemsKey('list-1'))).toBe(true);
    expect(isInvalidated(itemKey('item-1'))).toBe(true);
    expect(isInvalidated(upNextKey('org-1'))).toBe(true);
    expect(isInvalidated(candidatesKey('session-1'))).toBe(false);
    expect(isInvalidated(sessionCandidatesKey)).toBe(false);
    expect(isInvalidated(itemsKey('list-2'))).toBe(false);
    expect(isInvalidated(itemKey('item-2'))).toBe(false);
    expect(isInvalidated(listsKey('org-1'))).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(false);
  });

  it('keeps unrelated lists and details intact after items.move', async () => {
    seedQueries();
    const { move } = useTodoItemMutations('list-1');

    await settle(move, { id: 'item-1' });

    expect(isInvalidated(itemsKey('list-1'))).toBe(true);
    expect(isInvalidated(itemsKey('list-2'))).toBe(false);
    expect(isInvalidated(itemKey('item-1'))).toBe(true);
    expect(isInvalidated(itemKey('item-2'))).toBe(false);
    expect(isInvalidated(listsKey('org-1'))).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(false);
    expect(isInvalidated(sessionCandidatesKey)).toBe(false);
  });

  it('refreshes the affected session and previous todo after items.linkSession', async () => {
    seedQueries();
    client.setQueryData(sessionKey('session-1'), {
      id: 'item-old',
      listId: 'list-old',
      title: 'Old to-do',
      listName: 'Old list',
    });
    const { linkSession } = useTodoItemMutations('list-1');

    await settle(linkSession, { id: 'item-1', sessionId: 'session-1', origin: 'linked' });

    expect(isInvalidated(itemsKey('list-1'))).toBe(true);
    expect(isInvalidated(itemsKey('list-old'))).toBe(true);
    expect(isInvalidated(itemsKey('list-2'))).toBe(false);
    expect(isInvalidated(itemKey('item-1'))).toBe(true);
    expect(isInvalidated(itemKey('item-old'))).toBe(true);
    expect(isInvalidated(itemKey('item-2'))).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(true);
    expect(isInvalidated(sessionKey('session-2'))).toBe(false);
    expect(isInvalidated(upNextKey('org-1'))).toBe(true);
    expect(isInvalidated(sessionCandidatesKey)).toBe(true);
    expect(isInvalidated(listsKey('org-1'))).toBe(false);
  });

  it('refreshes cached item views when the previous link was never cached', async () => {
    seedQueries();
    // A session query that is observed before its first response has no data,
    // so the previous link is unknown while the query itself is still cached.
    client.removeQueries({ queryKey: sessionKey('session-1'), exact: true });
    client.getQueryCache().build(client, { queryKey: sessionKey('session-1') });
    const { linkSession } = useTodoItemMutations('list-1');

    await settle(linkSession, { id: 'item-1', sessionId: 'session-1', origin: 'linked' });

    expect(isInvalidated(itemsKey('list-1'))).toBe(true);
    expect(isInvalidated(itemsKey('list-2'))).toBe(true);
    expect(isInvalidated(itemsKey('list-old'))).toBe(true);
    expect(isInvalidated(itemKey('item-1'))).toBe(true);
    expect(isInvalidated(itemKey('item-2'))).toBe(true);
    expect(isInvalidated(itemKey('item-old'))).toBe(true);
    expect(isInvalidated(sessionKey('session-1'))).toBe(true);
    expect(isInvalidated(upNextKey('org-1'))).toBe(true);
    expect(isInvalidated(sessionCandidatesKey)).toBe(true);
    expect(isInvalidated(listsKey('org-1'))).toBe(false);
  });

  it('refreshes only the affected session after items.unlinkSession', async () => {
    seedQueries();
    const { unlinkSession } = useTodoItemMutations('list-1');

    await settle(unlinkSession, { id: 'item-1', sessionId: 'session-1' });

    expect(isInvalidated(itemsKey('list-1'))).toBe(true);
    expect(isInvalidated(itemsKey('list-2'))).toBe(false);
    expect(isInvalidated(itemKey('item-1'))).toBe(true);
    expect(isInvalidated(itemKey('item-2'))).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(true);
    expect(isInvalidated(sessionKey('session-2'))).toBe(false);
    expect(isInvalidated(upNextKey('org-1'))).toBe(true);
    expect(isInvalidated(sessionCandidatesKey)).toBe(true);
    expect(isInvalidated(listsKey('org-1'))).toBe(false);
  });

  it('scopes removeWithUndo invalidation to the deleted item, list, and linked sessions', async () => {
    vi.useFakeTimers();
    seedQueries();
    const item = todo('item-1', 'list-1', ['session-1']);
    client.setQueryData(itemsKey('list-1'), [item]);
    const { removeWithUndo } = useTodoItemMutations('list-1');

    removeWithUndo(item);
    await vi.advanceTimersByTimeAsync(5000);

    expect(deleteTodo).toHaveBeenCalledWith({ id: 'item-1' });
    expect(isInvalidated(itemsKey('list-1'))).toBe(true);
    expect(isInvalidated(itemsKey('list-2'))).toBe(false);
    expect(isInvalidated(itemKey('item-1'))).toBe(true);
    expect(isInvalidated(itemKey('item-2'))).toBe(false);
    expect(isInvalidated(sessionKey('session-1'))).toBe(true);
    expect(isInvalidated(sessionKey('session-2'))).toBe(false);
    expect(isInvalidated(listsKey('org-1'))).toBe(true);
    expect(isInvalidated(sessionCandidatesKey)).toBe(false);
  });
});
