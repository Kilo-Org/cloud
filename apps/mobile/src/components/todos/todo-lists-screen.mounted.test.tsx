// Deleting a to-do list no longer downloads every item just to find out
// whether the list is empty: the list row carries `totalCount` (open and
// finished items), and a missing count from an older backend still asks before
// deleting.

import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { type TodoList } from '@/lib/todos/todo-types';
import { TodoListsScreen } from './todo-lists-screen';
import '@/i18n';

const state = vi.hoisted(() => ({
  lists: [] as TodoList[],
  confirm: vi.fn(),
  remove: vi.fn(),
  update: vi.fn(),
  move: vi.fn(),
  haptic: vi.fn(),
  itemsList: vi.fn(),
  queryClientQuery: vi.fn(() => Promise.resolve([])),
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  selectionAsync: vi.fn(),
  NotificationFeedbackType: { Success: 'success' },
}));
vi.mock('@/lib/haptics', () => ({ notificationHaptic: state.haptic, selectionHaptic: vi.fn() }));
vi.mock('react-native-sortables', async () => {
  const React = await import('react');
  return {
    default: {
      Grid: (props: { data: TodoList[]; renderItem: (info: { item: TodoList }) => ReactNode }) =>
        React.createElement(
          'SortableGrid',
          null,
          props.data.map(item =>
            React.createElement(React.Fragment, { key: item.id }, props.renderItem({ item }))
          )
        ),
    },
  };
});
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
  History: 'History',
  ListTodo: 'ListTodo',
  Plus: 'Plus',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/context-control', () => ({
  ContextControl: 'ContextControl',
  CONTEXT_CONTROL_INLINE_MIN_DP: 0,
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/todos/todo-list-row', () => ({ TodoListRow: 'TodoListRow' }));
vi.mock('@/components/home/live-session-state', () => ({
  useLiveSessionContext: () => ({ organizationId: null, isReady: true }),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: state.confirm, dialog: null }),
}));
vi.mock('@/lib/hooks/use-todos', () => ({
  useTodoLists: () => ({
    data: state.lists,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useTodoListMutations: () => ({
    update: { mutate: state.update },
    move: { mutate: state.move },
    remove: { mutate: state.remove },
  }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000', mutedForeground: '#888' }),
}));
vi.mock('@/lib/screen-insets', () => ({ useSideInsetStyle: () => ({}) }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    todos: {
      items: {
        list: {
          queryOptions: (input: { listId: string }) => {
            state.itemsList(input);
            return {};
          },
        },
      },
    },
  }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ query: state.queryClientQuery }),
}));

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function makeList(overrides: Partial<TodoList> = {}): TodoList {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    organizationId: null,
    name: 'Groceries',
    emoji: null,
    gitUrl: null,
    mode: null,
    model: null,
    variant: null,
    position: 'hzzzzz',
    archivedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    openCount: 0,
    totalCount: 0,
    ...overrides,
  };
}

function renderScreen(lists: TodoList[]): TestRenderer.ReactTestRenderer {
  state.lists = lists;
  const mounted: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  act(() => {
    mounted.current = TestRenderer.create(createElement(TodoListsScreen, { tabHeader: null }));
  });
  if (!mounted.current) {
    throw new Error('renderer was not created');
  }
  renderer = mounted.current;
  return mounted.current;
}

function pressDelete(list: TodoList): void {
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  const row = renderer.root.findAllByType('TodoListRow')[0];
  if (!row) {
    throw new Error('Missing to-do list row');
  }
  act(() => {
    (row.props.onDelete as (list: TodoList) => void)(list);
  });
}

function expectNoItemsFetch(): void {
  expect(state.itemsList).not.toHaveBeenCalled();
  expect(state.queryClientQuery).not.toHaveBeenCalled();
}

beforeEach(() => {
  state.lists = [];
  state.confirm.mockClear();
  state.remove.mockClear();
  state.update.mockClear();
  state.move.mockClear();
  state.haptic.mockClear();
  state.itemsList.mockClear();
  state.queryClientQuery.mockClear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('To-do list delete confirmation', () => {
  it('deletes an empty list immediately without fetching its items', () => {
    const list = makeList({ totalCount: 0 });
    renderScreen([list]);

    pressDelete(list);

    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.haptic).toHaveBeenCalledOnce();
    expect(state.remove).toHaveBeenCalledExactlyOnceWith({ id: list.id });
    expectNoItemsFetch();
  });

  it('confirms before deleting a list whose only items are finished', () => {
    const list = makeList({ openCount: 0, totalCount: 2 });
    renderScreen([list]);

    pressDelete(list);

    expect(state.confirm).toHaveBeenCalledOnce();
    expect(state.remove).not.toHaveBeenCalled();
    expectNoItemsFetch();

    const request = state.confirm.mock.calls[0]?.[0] as { onConfirm: () => void };
    act(() => {
      request.onConfirm();
    });

    expect(state.haptic).toHaveBeenCalledOnce();
    expect(state.remove).toHaveBeenCalledExactlyOnceWith({ id: list.id });
  });

  it('confirms before deleting a list with open items', () => {
    const list = makeList({ openCount: 1, totalCount: 1 });
    renderScreen([list]);

    pressDelete(list);

    expect(state.confirm).toHaveBeenCalledOnce();
    expect(state.remove).not.toHaveBeenCalled();
    expectNoItemsFetch();
  });

  it('asks before deleting when an older backend omits totalCount', () => {
    const partial: Partial<TodoList> = { ...makeList({ openCount: 0 }) };
    delete partial.totalCount;
    const legacy = partial as TodoList;
    renderScreen([legacy]);

    pressDelete(legacy);

    expect(state.confirm).toHaveBeenCalledOnce();
    expect(state.remove).not.toHaveBeenCalled();
    expectNoItemsFetch();
  });
});
