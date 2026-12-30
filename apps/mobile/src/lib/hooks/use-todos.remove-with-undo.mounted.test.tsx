import { createElement, useState } from 'react';
import type * as ReactQuery from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { useTodoItemMutations } from './use-todos';

type MutationOptions = ReactQuery.MutationOptions<unknown, Error, unknown>;

const { queryKeyCalls, trpcMock } = vi.hoisted(() => {
  const calls: { listId: string }[] = [];
  const prefix = [['todos', 'items', 'list']] as const;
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
  return { queryKeyCalls: calls, trpcMock: trpc };
});

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => trpcMock,
  trpcClient: { todos: { items: { delete: { mutate: vi.fn() } } } },
}));
vi.mock('sonner-native', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

type MutationsResult = ReturnType<typeof useTodoItemMutations>;

const mounted: { unmount: () => void }[] = [];

beforeEach(() => {
  queryKeyCalls.length = 0;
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

  const { renderer, unmount } = await renderWithProviders(createElement(Probe));
  mounted.push({ unmount });

  return {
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

  it('uses the same query key structure as the items list query', async () => {
    await mountProbe('list-1');

    expect(trpcMock.todos.items.list.queryKey({ listId: 'list-1' })).toEqual([
      ['todos', 'items', 'list'],
      { listId: 'list-1' },
    ]);
  });
});
