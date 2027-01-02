import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { type TodoItem, type TodoList } from '@/lib/todos/todo-types';
import { TodoListScreen } from './todo-list-screen';

const harness = vi.hoisted(() => ({
  lists: [] as TodoList[],
  items: [] as TodoItem[],
  updateMutate: vi.fn(),
  review: vi.fn(),
  startNow: vi.fn(),
  isStarting: () => false,
  removeWithUndo: vi.fn(),
  router: { push: vi.fn() },
  rowRenders: new Map<string, number>(),
  rowProps: new Map<string, Record<string, unknown>>(),
}));

vi.mock('expo-haptics', () => ({
  NotificationFeedbackType: { Success: 'success' },
}));
vi.mock('expo-router', () => ({
  useRouter: () => harness.router,
}));
vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
}));
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: 'KeyboardAvoidingView',
}));
vi.mock('react-native-reanimated', async () => {
  const { useRef } = await import('react');
  return {
    default: { ScrollView: 'ScrollView' },
    useAnimatedRef: () => useRef(null),
  };
});
vi.mock('react-native-sortables', async () => {
  const { createElement, Fragment } = await import('react');
  return {
    default: {
      Grid: ({
        data,
        renderItem,
      }: {
        data: TodoItem[];
        renderItem: (info: { item: TodoItem; index: number }) => ReactNode;
      }) =>
        data.map((item, index) =>
          createElement(Fragment, { key: item.id }, renderItem({ item, index }))
        ),
    },
  };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/todos/todo-quick-add', () => ({ TodoQuickAdd: 'TodoQuickAdd' }));
vi.mock('@/components/todos/use-todo-list-defaults-summary', () => ({
  useTodoListDefaultsSummary: () => null,
}));
vi.mock('@/components/todos/use-start-todo', () => ({
  useStartTodo: () => ({
    review: harness.review,
    startNow: harness.startNow,
    isStarting: harness.isStarting,
  }),
}));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
  Settings2: 'Settings2',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/todos/todo-item-row', async () => {
  const { createElement, memo } = await import('react');
  const TodoItemRow = memo(function TodoItemRow(props: Record<string, unknown>) {
    const item = props.item as TodoItem;
    harness.rowRenders.set(item.id, (harness.rowRenders.get(item.id) ?? 0) + 1);
    harness.rowProps.set(item.id, props);
    return createElement('TodoRow', { testID: `row-${item.id}` });
  });
  return { TodoItemRow };
});
vi.mock('@/lib/haptics', () => ({
  notificationHaptic: vi.fn(),
  selectionHaptic: vi.fn(),
}));
vi.mock('@/lib/agents-sessions-route', () => ({ AGENTS_SESSIONS_HREF: '/' }));
vi.mock('@/lib/a11y/tap-target', () => ({ ROW_TARGET_CLASS: '' }));
vi.mock('@/lib/screen-insets', () => ({ useDetailScreenBottomPadding: () => 0 }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666' }),
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: 'org-1' }),
}));
vi.mock('@/lib/todos/todo-routes', () => ({
  todoItemPath: (id: string) => `/todos/${id}`,
  todoListSettingsPath: ({ listId }: { listId: string }) => `/todos/${listId}/settings`,
}));
vi.mock('@/lib/todos/todo-query-error', () => ({
  selectTodoQueryErrorView: () => ({ variant: 'error', showRetry: false }),
}));
vi.mock('@/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
}));
vi.mock('@/lib/hooks/use-todos', () => ({
  PENDING_TODO_ID_PREFIX: 'pending:',
  useTodoLists: () => ({ data: harness.lists, isSuccess: true, isPending: false }),
  useTodoItems: () => ({ data: harness.items, isPending: false, isError: false }),
  useTodoItemMutations: () => ({
    create: { mutate: vi.fn(), mutateAsync: vi.fn() },
    update: { mutate: harness.updateMutate },
    move: { mutate: vi.fn() },
    removeWithUndo: harness.removeWithUndo,
  }),
}));

const list: TodoList = {
  id: '00000000-0000-4000-8000-000000000001',
  organizationId: 'org-1',
  name: 'Release checklist',
  emoji: null,
  gitUrl: 'github:Saved/Repository',
  mode: 'plan',
  model: 'provider/list-model',
  variant: 'high',
  position: 'a0',
  archivedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  openCount: 3,
  totalCount: 3,
};

const firstItem: TodoItem = {
  id: '00000000-0000-4000-8000-000000000002',
  listId: list.id,
  title: 'First',
  notes: null,
  doneAt: null,
  position: 'a0',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  sessions: [],
};
const secondItem: TodoItem = {
  id: '00000000-0000-4000-8000-000000000003',
  listId: list.id,
  title: 'Second',
  notes: null,
  doneAt: null,
  position: 'a1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  sessions: [],
};
const thirdItem: TodoItem = {
  id: '00000000-0000-4000-8000-000000000004',
  listId: list.id,
  title: 'Third',
  notes: null,
  doneAt: null,
  position: 'a2',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  sessions: [],
};
const openItems: TodoItem[] = [firstItem, secondItem, thirdItem];

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function renderScreen() {
  act(() => {
    renderer?.update(<TodoListScreen listId={list.id} />);
  });
}

function rowProps(id: string): Record<string, unknown> {
  const props = harness.rowProps.get(id);
  if (!props) {
    throw new Error(`No rendered row for ${id}`);
  }
  return props;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  harness.lists = [list];
  harness.items = openItems;
  harness.rowRenders.clear();
  harness.rowProps.clear();
  harness.updateMutate.mockClear();
  harness.review.mockClear();
  harness.startNow.mockClear();
  harness.removeWithUndo.mockClear();
  act(() => {
    renderer = TestRenderer.create(<TodoListScreen listId={list.id} />);
  });
});

afterEach(() => {
  act(() => {
    renderer?.unmount();
  });
  renderer = undefined;
  vi.unstubAllGlobals();
});

describe('TodoListScreen memoized rows', () => {
  it('keeps row callbacks stable across parent renders with a fresh mutation result', () => {
    expect(harness.rowRenders.size).toBe(3);
    for (const item of openItems) {
      expect(harness.rowRenders.get(item.id)).toBe(1);
    }
    const firstCallbacks = {
      onOpen: rowProps(firstItem.id).onOpen,
      onToggleDone: rowProps(firstItem.id).onToggleDone,
      onDelete: rowProps(firstItem.id).onDelete,
      onStart: rowProps(firstItem.id).onStart,
      onStartNow: rowProps(firstItem.id).onStartNow,
    };

    renderScreen();

    for (const item of openItems) {
      expect(harness.rowRenders.get(item.id)).toBe(1);
      expect(typeof rowProps(item.id).onOpen).toBe('function');
    }
    expect(rowProps(firstItem.id).onOpen).toBe(firstCallbacks.onOpen);
    expect(rowProps(firstItem.id).onToggleDone).toBe(firstCallbacks.onToggleDone);
    expect(rowProps(firstItem.id).onDelete).toBe(firstCallbacks.onDelete);
    expect(rowProps(firstItem.id).onStart).toBe(firstCallbacks.onStart);
    expect(rowProps(firstItem.id).onStartNow).toBe(firstCallbacks.onStartNow);

    act(() => {
      (firstCallbacks.onToggleDone as (item: TodoItem) => void)(firstItem);
    });
    expect(harness.updateMutate).toHaveBeenCalledWith({ id: firstItem.id, done: true });

    const doneItem: TodoItem = { ...secondItem, doneAt: '2026-01-02T00:00:00.000Z' };
    act(() => {
      (firstCallbacks.onToggleDone as (item: TodoItem) => void)(doneItem);
    });
    expect(harness.updateMutate).toHaveBeenLastCalledWith({ id: doneItem.id, done: false });
  });

  it('keeps start callbacks stable while reading latest list defaults after refresh', () => {
    const originalProps = rowProps(firstItem.id);
    const refreshedList: TodoList = {
      ...list,
      name: 'Renamed checklist',
      openCount: 7,
      gitUrl: 'github:Other/Repository',
      mode: 'debug',
      model: 'provider/other-model',
      variant: 'low',
      organizationId: 'org-2',
    };
    harness.lists = [refreshedList];
    // Keep the same row item objects to model a refetch that does not change rows;
    // the list object itself still changes identity and defaults.
    harness.items = [...openItems];

    renderScreen();

    for (const item of openItems) {
      expect(harness.rowRenders.get(item.id)).toBe(1);
    }
    expect(rowProps(firstItem.id).onStart).toBe(originalProps.onStart);
    expect(rowProps(firstItem.id).onStartNow).toBe(originalProps.onStartNow);

    act(() => {
      (originalProps.onStart as (item: TodoItem) => void)(firstItem);
      (originalProps.onStartNow as (item: TodoItem) => void)(secondItem);
    });
    expect(harness.review).toHaveBeenCalledWith(firstItem, refreshedList);
    expect(harness.startNow).toHaveBeenCalledWith(secondItem, refreshedList);
  });
});
