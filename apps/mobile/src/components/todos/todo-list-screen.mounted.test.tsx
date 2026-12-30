import { type ReactNode, useEffect, useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTodoItemMutations } from '@/lib/hooks/use-todos';
import { type TodoItem, type TodoList } from '@/lib/todos/todo-types';
import { createTestQueryClient, waitFor } from '@/test/render-with-providers';
import { act, TestRenderer } from '@/test/renderer';

import { TodoListScreen } from './todo-list-screen';

type TouchableLikeProps = {
  accessibilityLabel?: string;
  children?: ReactNode;
  onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
  onLongPress?: () => void;
  onPress?: () => void;
  [key: string]: unknown;
};

const state = vi.hoisted(() => {
  const data = {
    lists: [] as TodoList[],
    items: [] as TodoItem[],
  };
  const keys = {
    lists: (organizationId: string | null, includeArchived?: boolean) => [
      ['todos', 'lists', 'list'],
      includeArchived === undefined ? { organizationId } : { organizationId, includeArchived },
    ],
    items: (listId: string) => [['todos', 'items', 'list'], { listId }],
    item: (id: string) => [['todos', 'items', 'get'], { id }],
  };
  const updateInputs: unknown[] = [];
  const mutationOptions = (record?: unknown[]) => (options: Record<string, unknown>) => ({
    ...options,
    mutationFn: (input: unknown) => {
      record?.push(input);
      return Promise.resolve(undefined);
    },
  });

  const trpc = {
    todos: {
      lists: {
        list: {
          queryKey: (input: { organizationId: string | null; includeArchived?: boolean }) =>
            keys.lists(input.organizationId, input.includeArchived),
          queryOptions: (input: { organizationId: string | null; includeArchived?: boolean }) => ({
            queryKey: keys.lists(input.organizationId, input.includeArchived),
            queryFn: () => Promise.resolve(data.lists),
          }),
          pathFilter: () => ({ queryKey: [['todos', 'lists', 'list']] }),
        },
      },
      items: {
        list: {
          queryKey: (input: { listId: string }) => keys.items(input.listId),
          queryOptions: (input: { listId: string }) => ({
            queryKey: keys.items(input.listId),
            queryFn: () => Promise.resolve(data.items),
            structuralSharing: false,
          }),
          pathFilter: () => ({ queryKey: [['todos', 'items', 'list']] }),
        },
        get: {
          queryKey: (input: { id: string }) => keys.item(input.id),
          pathFilter: () => ({ queryKey: [['todos', 'items', 'get']] }),
        },
        upNext: {
          pathFilter: () => ({ queryKey: [['todos', 'items', 'upNext']] }),
        },
        forSession: {
          queryKey: (input: { sessionId: string }) => [
            ['todos', 'items', 'forSession'],
            { sessionId: input.sessionId },
          ],
          pathFilter: () => ({ queryKey: [['todos', 'items', 'forSession']] }),
        },
        candidatesForSession: {
          pathFilter: () => ({ queryKey: [['todos', 'items', 'candidatesForSession']] }),
        },
        create: { mutationOptions: mutationOptions() },
        update: { mutationOptions: mutationOptions(updateInputs) },
        move: { mutationOptions: mutationOptions() },
        linkSession: { mutationOptions: mutationOptions() },
        unlinkSession: { mutationOptions: mutationOptions() },
      },
    },
  };

  const deleteRpc = vi.fn(() => Promise.resolve(undefined));
  return {
    colors: { foreground: '#000000', mutedForeground: '#666666', primary: '#000000' },
    data,
    deleteRpc,
    isStarting: (_id: string) => false,
    keys,
    notificationAsync: vi.fn(() => Promise.resolve(undefined)),
    organization: { organizationId: null as string | null },
    review: vi.fn(),
    router: { push: vi.fn() },
    rowRenders: new Map<string, number>(),
    selectionAsync: vi.fn(() => Promise.resolve(undefined)),
    startNow: vi.fn(() => Promise.resolve(undefined)),
    toast: Object.assign(vi.fn(), { error: vi.fn() }),
    trpc,
    updateInputs,
    useTRPC: () => trpc,
    watchedTitles: new Set<string>(),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('expo-router', () => ({
  useRouter: () => state.router,
}));
vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'android', select: (values: { android?: unknown }) => values.android },
  Pressable: 'Pressable',
  StyleSheet: { flatten: (style: unknown) => style, create: (style: unknown) => style },
  Text: 'Text',
  View: 'View',
  useColorScheme: () => 'light',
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
vi.mock('react-native-gesture-handler/ReanimatedSwipeable', () => ({
  default: 'Swipeable',
  SwipeDirection: { RIGHT: 'right', LEFT: 'left' },
}));
vi.mock('expo-haptics', () => ({
  notificationAsync: state.notificationAsync,
  selectionAsync: state.selectionAsync,
  NotificationFeedbackType: { Success: 'success' },
  ImpactFeedbackStyle: { Medium: 'medium' },
}));
vi.mock('sonner-native', () => ({ toast: state.toast }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: state.useTRPC,
  trpcClient: { todos: { items: { delete: { mutate: state.deleteRpc } } } },
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => state.organization,
}));
vi.mock('@/lib/screen-insets', () => ({
  useDetailScreenBottomPadding: () => 16,
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => state.colors,
  useMutedDisabledInk: () => '#666666',
}));
vi.mock('@/lib/todos/todo-query-error', () => ({
  selectTodoQueryErrorView: () => ({ variant: 'server', showRetry: true }),
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/todos/todo-quick-add', () => ({ TodoQuickAdd: 'TodoQuickAdd' }));
vi.mock('@/components/todos/use-start-todo', () => ({
  useStartTodo: () => ({
    review: state.review,
    startNow: state.startNow,
    isStarting: state.isStarting,
  }),
}));
vi.mock('@/components/todos/use-todo-list-defaults-summary', () => ({
  useTodoListDefaultsSummary: () => null,
}));
vi.mock('@/components/todos/todo-row-touchable', async () => {
  const { createElement } = await import('react');
  return {
    RowTouchable: ({ children, ...props }: TouchableLikeProps) => {
      const label = props.accessibilityLabel;
      if (typeof label === 'string' && state.watchedTitles.has(label)) {
        state.rowRenders.set(label, (state.rowRenders.get(label) ?? 0) + 1);
      }
      return createElement('RowTouchable', props, children);
    },
  };
});
vi.mock('@/components/ui/activity-indicator', () => ({
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('@/components/ui/icons', () => {
  const names = [
    'Bot',
    'Check',
    'ChevronDown',
    'Circle',
    'CircleCheck',
    'CircleDot',
    'GitPullRequest',
    'HelpCircle',
    'Play',
    'RotateCcw',
    'Settings2',
    'Trash2',
  ] as const;
  return Object.fromEntries(names.map(name => [name, name]));
});
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

const LIST_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_A_ID = '22222222-2222-4222-8222-222222222222';
const ITEM_B_ID = '33333333-3333-4333-8333-333333333333';
const TODO_UNDO_WINDOW_MS = 5000;

const listV1: TodoList = {
  id: LIST_ID,
  organizationId: null,
  name: 'Release checklist',
  emoji: null,
  gitUrl: 'saved/repository',
  mode: 'plan',
  model: 'provider/list-model',
  variant: 'high',
  position: 'a0',
  archivedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  openCount: 2,
  totalCount: 2,
};

const itemA: TodoItem = {
  id: ITEM_A_ID,
  listId: LIST_ID,
  title: 'Release notes',
  notes: null,
  doneAt: null,
  position: 'a0',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  sessions: [],
};

const itemB: TodoItem = {
  id: ITEM_B_ID,
  listId: LIST_ID,
  title: 'Tag build',
  notes: null,
  doneAt: null,
  position: 'b0',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  sessions: [],
};

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
let queryClient = createTestQueryClient();
let bumpParent: () => void = () => undefined;
const removeUndoRefs: ((item: TodoItem) => void)[] = [];

function RemoveUndoProbe() {
  const { removeWithUndo } = useTodoItemMutations(LIST_ID);
  removeUndoRefs.push(removeWithUndo);
  return null;
}

function Parent({ listId }: Readonly<{ listId: string }>) {
  const [, setTick] = useState(0);
  useEffect(() => {
    bumpParent = () => {
      setTick(value => value + 1);
    };
    return () => {
      bumpParent = () => undefined;
    };
  }, []);
  return (
    <>
      <TodoListScreen listId={listId} />
      <RemoveUndoProbe />
    </>
  );
}

function seed(items: TodoItem[] = [itemA, itemB]) {
  state.data.lists = [listV1];
  state.data.items = items;
  queryClient.setQueryData(state.keys.lists(null, true), [listV1]);
  queryClient.setQueryData(state.keys.items(LIST_ID), items);
}

function mountTree() {
  act(() => {
    renderer = TestRenderer.create(
      <QueryClientProvider client={queryClient}>
        <Parent listId={LIST_ID} />
      </QueryClientProvider>
    );
  });
}

function renderedTree() {
  if (!renderer) {
    throw new Error('The todo list screen is not mounted');
  }
  return renderer.root;
}

function rowTouchables(): TouchableLikeProps[] {
  return renderedTree()
    .findAll(node => (node.type as string) === 'RowTouchable')
    .map(node => node.props as TouchableLikeProps);
}

function titleRow(title: string) {
  const row = rowTouchables().find(candidate => candidate.accessibilityLabel === title);
  if (!row) {
    throw new Error(`No row found for ${title}`);
  }
  return row;
}

function startControl() {
  const row = rowTouchables().find(candidate => typeof candidate.onLongPress === 'function');
  if (!row) {
    throw new Error('No start control found');
  }
  return row;
}

function headerTitle() {
  const header = renderedTree().find(node => (node.type as string) === 'ScreenHeader');
  return (header.props as { title?: string }).title;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  renderer = undefined;
  queryClient = createTestQueryClient();
  state.data.lists = [];
  state.data.items = [];
  state.deleteRpc.mockClear().mockResolvedValue(undefined);
  state.notificationAsync.mockClear();
  state.review.mockClear();
  state.rowRenders.clear();
  state.selectionAsync.mockClear();
  state.startNow.mockClear();
  state.toast.mockClear();
  state.toast.error.mockClear();
  state.updateInputs.length = 0;
  state.watchedTitles.clear();
  state.watchedTitles.add(itemA.title);
  state.watchedTitles.add(itemB.title);
  removeUndoRefs.length = 0;
});

afterEach(() => {
  act(() => {
    renderer?.unmount();
  });
  renderer = undefined;
  queryClient.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('TodoListScreen row memoization', () => {
  it('does not re-render unchanged rows on an unrelated parent update', () => {
    seed();
    mountTree();
    expect(state.rowRenders.get(itemA.title)).toBeGreaterThan(0);
    expect(state.rowRenders.get(itemB.title)).toBeGreaterThan(0);
    state.rowRenders.clear();

    act(() => {
      bumpParent();
    });

    expect(state.rowRenders.size).toBe(0);
    expect(titleRow(itemA.title)).toBeDefined();
    expect(titleRow(itemB.title)).toBeDefined();
  });

  it('does not re-render unchanged rows when the lists query refreshes', async () => {
    seed();
    mountTree();
    state.rowRenders.clear();
    const updatedList: TodoList = {
      ...listV1,
      name: 'Updated checklist',
      gitUrl: 'github:Updated/Repository',
      mode: 'debug',
      model: 'provider/updated-model',
      variant: 'low',
    };

    act(() => {
      queryClient.setQueryData(state.keys.lists(null, true), [updatedList]);
    });
    await waitFor(() => headerTitle() === 'Updated checklist');

    expect(state.rowRenders.size).toBe(0);
    expect(titleRow(itemA.title)).toBeDefined();
  });

  it('re-renders only the row whose item changed', async () => {
    seed();
    mountTree();
    state.rowRenders.clear();
    const updatedItem: TodoItem = { ...itemA, notes: 'Updated note' };

    act(() => {
      queryClient.setQueryData(state.keys.items(LIST_ID), [updatedItem, itemB]);
    });
    await waitFor(() => (state.rowRenders.get(itemA.title) ?? 0) > 0);

    expect(state.rowRenders.get(itemB.title)).toBeUndefined();
  });

  it('keeps removeWithUndo identity stable across parent updates', () => {
    seed([itemA]);
    mountTree();
    const before = removeUndoRefs.at(-1);
    expect(before).toBeDefined();

    act(() => {
      bumpParent();
    });

    expect(removeUndoRefs.at(-1)).toBe(before);
  });
});

describe('TodoListScreen row actions', () => {
  it('passes the latest list defaults to start and start-now', async () => {
    seed([itemA]);
    mountTree();
    startControl().onPress?.();
    expect(state.review).toHaveBeenLastCalledWith(itemA, listV1);

    const updatedList: TodoList = {
      ...listV1,
      name: 'Updated checklist',
      gitUrl: 'github:Updated/Repository',
      mode: 'debug',
      model: 'provider/updated-model',
      variant: 'low',
    };
    act(() => {
      queryClient.setQueryData(state.keys.lists(null, true), [updatedList]);
    });
    await waitFor(() => headerTitle() === 'Updated checklist');

    startControl().onPress?.();
    startControl().onLongPress?.();
    expect(state.review).toHaveBeenLastCalledWith(itemA, updatedList);
    expect(state.startNow).toHaveBeenLastCalledWith(itemA, updatedList);
  });

  it('sends the toggle payload and keeps the completion haptic', async () => {
    seed([itemA]);
    mountTree();

    act(() => {
      titleRow(itemA.title).onAccessibilityAction?.({ nativeEvent: { actionName: 'toggleDone' } });
    });
    await waitFor(() => state.updateInputs.length === 1);

    expect(state.updateInputs).toEqual([{ id: itemA.id, done: true }]);
    expect(state.notificationAsync).toHaveBeenCalledWith('success');
  });

  it('hides the deleted row during undo and invalidates the item and list caches', async () => {
    seed([itemA, itemB]);
    mountTree();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    vi.useFakeTimers();

    act(() => {
      titleRow(itemA.title).onAccessibilityAction?.({ nativeEvent: { actionName: 'delete' } });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(titleRow(itemB.title)).toBeDefined();
    expect(rowTouchables().some(row => row.accessibilityLabel === itemA.title)).toBe(false);
    expect(state.deleteRpc).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TODO_UNDO_WINDOW_MS);
      await Promise.resolve();
    });

    expect(state.deleteRpc).toHaveBeenCalledWith({ id: itemA.id });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: state.keys.items(LIST_ID) });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: [['todos', 'lists', 'list']] });
  });
});
