import { createElement, useState } from 'react';
import type * as ReactQuery from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type TodoItem } from '@/lib/todos/todo-types';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { useTodoItemMutations } from './use-todos';

type MutationOptions = ReactQuery.MutationOptions<unknown, Error, unknown>;

const { queryKeyCalls, toastMock, trpcMock } = vi.hoisted(() => {
  const calls: { listId: string }[] = [];
  const prefix = [['todos', 'items', 'list']] as const;
  const toast = Object.assign(vi.fn(), { error: vi.fn() });
  const trpc = {
    todos: {
      pathFilter: () => ({ queryKey: [['todos']] }),
      lists: {
        list: {
          queryKey: () => [
            ['todos', 'lists', 'list'],
            { organizationId: null, includeArchived: true },
          ],
          pathFilter: () => ({ queryKey: [['todos', 'lists', 'list']] }),
        },
      },
      items: {
        list: {
          queryKey: (input: { listId: string }) => {
            calls.push(input);
            return [...prefix, { listId: input.listId }];
          },
          pathFilter: () => ({ queryKey: [['todos', 'items', 'list']] }),
        },
        get: {
          queryKey: ({ id }: { id: string }) => [['todos', 'items', 'get'], { id }],
          pathFilter: () => ({ queryKey: [['todos', 'items', 'get']] }),
        },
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
        create: {
          mutationOptions: (options: MutationOptions) => ({
            ...options,
            mutationFn: () => Promise.resolve(undefined),
          }),
        },
        update: {
          mutationOptions: (options: MutationOptions) => ({
            ...options,
            mutationFn: () => Promise.resolve(undefined),
          }),
        },
        move: {
          mutationOptions: (options: MutationOptions) => ({
            ...options,
            mutationFn: () => Promise.resolve(undefined),
          }),
        },
        linkSession: {
          mutationOptions: (options: MutationOptions) => ({
            ...options,
            mutationFn: () => Promise.resolve(undefined),
          }),
        },
        unlinkSession: {
          mutationOptions: (options: MutationOptions) => ({
            ...options,
            mutationFn: () => Promise.resolve(undefined),
          }),
        },
      },
    },
  };
  return { queryKeyCalls: calls, toastMock: toast, trpcMock: trpc };
});

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => trpcMock,
  trpcClient: { todos: { items: { delete: { mutate: vi.fn() } } } },
}));
vi.mock('sonner-native', () => ({ toast: toastMock }));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

type MutationsResult = ReturnType<typeof useTodoItemMutations>;

const mounted: { unmount: () => void }[] = [];

beforeEach(() => {
  queryKeyCalls.length = 0;
  toastMock.mockClear();
  toastMock.error.mockClear();
});

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    entry.unmount();
  }
});

function requireRender(renders: MutationsResult[], index: number): MutationsResult {
  const render = renders[index];
  if (!render) {
    throw new Error(`expected a render at index ${index}`);
  }
  return render;
}

/** Mounts the item mutations for a list that can re-render without changing props. */
async function mountProbe(initialListId: string) {
  const renders: MutationsResult[] = [];

  function Probe() {
    const [listId] = useState(initialListId);
    const [, setTick] = useState(0);
    renders.push(useTodoItemMutations(listId));
    return createElement('ProbeActions', {
      onRerender: () => {
        setTick(tick => tick + 1);
      },
    });
  }

  const { queryClient, renderer, unmount } = await renderWithProviders(createElement(Probe));
  mounted.push({ unmount });

  return {
    queryClient,
    renders,
    rerender: () => {
      act(() => {
        (renderer.root.findByType('ProbeActions').props.onRerender as () => void)();
      });
    },
  };
}

/** Mounts the item mutations with a switchable list id. */
async function mountSwitchableProbe() {
  const renders: MutationsResult[] = [];

  function Probe() {
    const [listId, setListId] = useState('list-1');
    renders.push(useTodoItemMutations(listId));
    return createElement('ProbeActions', {
      onSwitchList: () => {
        setListId('list-2');
      },
    });
  }

  const { renderer, unmount } = await renderWithProviders(createElement(Probe));
  mounted.push({ unmount });

  return {
    renders,
    switchList: () => {
      act(() => {
        (renderer.root.findByType('ProbeActions').props.onSwitchList as () => void)();
      });
    },
  };
}

describe('useTodoItemMutations callback identity', () => {
  it('keeps removeWithUndo stable across unrelated parent renders without rebuilding the query key', async () => {
    const { renders, rerender } = await mountProbe('list-1');

    expect(queryKeyCalls).toEqual([{ listId: 'list-1' }]);

    rerender();
    rerender();

    const first = requireRender(renders, 0);
    expect(renders.length).toBeGreaterThanOrEqual(3);
    for (const render of renders) {
      expect(render.removeWithUndo).toBe(first.removeWithUndo);
    }
    expect(queryKeyCalls).toEqual([{ listId: 'list-1' }]);
  });

  it('rebuilds the query key and removeWithUndo when the list changes', async () => {
    const { renders, switchList } = await mountSwitchableProbe();

    const first = requireRender(renders, 0);
    switchList();

    const last = requireRender(renders, renders.length - 1);
    expect(last.removeWithUndo).not.toBe(first.removeWithUndo);
    expect(queryKeyCalls).toEqual([{ listId: 'list-1' }, { listId: 'list-2' }]);
  });

  it('refreshes the cache entry under the items list query key when removeWithUndo runs', async () => {
    const { queryClient, renders } = await mountProbe('list-1');
    const item: TodoItem = {
      id: 'todo-1',
      listId: 'list-1',
      title: 'todo-1',
      notes: null,
      doneAt: null,
      position: '',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      sessions: [],
    };
    const expectedKey = [['todos', 'items', 'list'], { listId: 'list-1' }];
    queryClient.setQueryData<TodoItem[]>(expectedKey, [item]);
    const before = queryClient.getQueryState(expectedKey)?.dataUpdateCount;

    requireRender(renders, 0).removeWithUndo(item);

    expect(queryClient.getQueryState(expectedKey)?.dataUpdateCount).toBeGreaterThan(before ?? 0);
    expect(queryClient.getQueryData<TodoItem[]>(expectedKey)).toEqual([item]);
    // Dismiss the undo toast so the held delete timer is cleared.
    const call = toastMock.mock.calls[0]?.[1] as { action?: { onClick?: () => void } } | undefined;
    call?.action?.onClick?.();
  });
});
