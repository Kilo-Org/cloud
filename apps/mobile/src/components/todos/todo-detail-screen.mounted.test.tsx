// The to-do detail screen's states wear the stock pushed-screen header, named
// with the to-do surface's title until the read brings the to-do's own. The
// running read also reserves the eyebrow line the loaded body paints for the
// to-do's list, with its placeholder bar, so the body lands without moving. A
// read that stopped has no label coming: the terminal states drop that line, so
// the heading and its back control sit on the header's first line.

import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as NowTickerModule from '@/lib/hooks/use-now-ticker';
import { resetNowTickersForTests } from '@/lib/hooks/now-ticker-store';
import { act, TestRenderer } from '@/test/renderer';

import { i18n } from '@/i18n';
import { type TodoItemDetail } from '@/lib/todos/todo-types';
import { TodoDetailScreen } from './todo-detail-screen';
import { TodoSessionRow } from './todo-session-row';

const query = vi.hoisted(() => ({
  data: undefined as unknown,
  isError: false,
  isFetching: false,
  error: null as unknown,
  refetch: vi.fn(),
}));

type HeaderProps = {
  title?: string;
  titleNumberOfLines?: number;
  reserveTitleSpace?: boolean;
  reserveEyebrow?: boolean;
  eyebrowPlaceholder?: unknown;
  backFallback?: unknown;
  inlineActions?: ReactNode;
};

const headers = vi.hoisted(() => ({
  rendered: [] as HeaderProps[],
}));

const mutations = vi.hoisted(() => ({
  calls: 0,
  update: { mutate: vi.fn(), mutateAsync: vi.fn() },
  linkSession: { mutate: vi.fn() },
  unlinkSession: { mutate: vi.fn() },
}));

const nowTicker = vi.hoisted(() => ({ calls: 0 }));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 24, bottom: 34, left: 0, right: 0 }),
}));
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: 'KeyboardAvoidingView',
}));
vi.mock('expo-router', () => ({
  useFocusEffect: () => undefined,
}));
vi.mock('@expo/react-native-action-sheet', () => ({
  useActionSheet: () => ({ showActionSheetWithOptions: vi.fn() }),
}));
vi.mock('@/components/agents/use-agent-session-navigator', () => ({
  useAgentSessionNavigator: () => vi.fn(),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));
vi.mock('@/lib/hooks/use-themed-action-sheet', () => ({
  useThemedActionSheetOptions: () => ({}),
}));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/todos/todo-status-chip', () => ({ TodoStatusChip: 'TodoStatusChip' }));
vi.mock('@/components/ui/section-header', () => ({ SectionHeader: 'SectionHeader' }));
vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: 'success' },
}));
vi.mock('@/lib/haptics', () => ({ notificationHaptic: vi.fn() }));
vi.mock('@/components/rename-modal', () => ({ RenameModal: 'RenameModal' }));
vi.mock('@/components/todos/todo-notes-section', () => ({ TodoNotesSection: 'TodoNotesSection' }));
vi.mock('@/components/todos/todo-start-actions', () => ({ TodoStartActions: 'TodoStartActions' }));
vi.mock('@/components/ui/icons', () => ({
  Circle: 'Circle',
  CircleCheck: 'CircleCheck',
  MoreHorizontal: 'MoreHorizontal',
}));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: HeaderProps) => {
    headers.rendered.push(props);
    return props.inlineActions ?? null;
  },
}));
vi.mock('@/lib/hooks/use-now-ticker', async importOriginal => {
  const actual = await importOriginal<typeof NowTickerModule>();
  return {
    ...actual,
    useNowTicker: () => {
      nowTicker.calls += 1;
      throw new Error('useNowTicker must not be used by the todo detail body');
    },
  };
});
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ primary: '#000', mutedForeground: '#888' }),
}));
vi.mock('@/lib/hooks/use-todos', () => ({
  useTodoItem: () => query,
  useTodoItemMutations: () => {
    mutations.calls += 1;
    return {
      update: mutations.update,
      linkSession: mutations.linkSession,
      unlinkSession: mutations.unlinkSession,
    };
  },
}));

function renderScreen(itemId = 'item-1'): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(TodoDetailScreen, { itemId }));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function linkedTodo(linkedAt: string): TodoItemDetail {
  return {
    id: 'item-1',
    listId: 'list-1',
    title: 'Ship the release',
    notes: '',
    doneAt: null,
    position: 'a0',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sessions: [
      {
        sessionId: 'ses-1',
        title: null,
        status: null,
        prUrl: null,
        prVerified: false,
        lastActivityAt: null,
        origin: 'linked',
        linkedAt,
      },
    ],
    list: {
      id: 'list-1',
      organizationId: null,
      name: 'Release',
      emoji: null,
      gitUrl: null,
      mode: null,
      model: null,
      variant: null,
      position: 'a0',
      archivedAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      openCount: 1,
      totalCount: 1,
    },
  } satisfies TodoItemDetail;
}

function texts(renderer: TestRenderer.ReactTestRenderer): unknown[] {
  return renderer.root
    .findAll(node => (node.type as unknown) === 'Text')
    .map(node => {
      const props = node.props as { children?: unknown };
      return props.children;
    });
}

const BASE_TIME = Date.parse('2026-01-01T00:00:00.000Z');

beforeEach(() => {
  query.data = undefined;
  query.isError = false;
  query.isFetching = false;
  query.error = null;
  query.refetch.mockClear();
  headers.rendered = [];
  mutations.calls = 0;
  mutations.update.mutate.mockReset();
  mutations.update.mutateAsync.mockReset();
  mutations.linkSession.mutate.mockReset();
  mutations.unlinkSession.mutate.mockReset();
  nowTicker.calls = 0;
});

afterEach(() => {
  resetNowTickersForTests();
  vi.clearAllTimers();
  vi.useRealTimers();
});

const DETAIL_TODO = {
  id: 'item-1',
  listId: 'list-1',
  title: 'Ship the release',
  notes: '# Notes',
  doneAt: null,
  position: 'a0',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  sessions: [
    {
      sessionId: 'session-1',
      title: 'Session',
      status: null,
      prUrl: null,
      prVerified: true,
      lastActivityAt: null,
      origin: 'linked',
      linkedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  list: {
    id: 'list-1',
    organizationId: null,
    name: 'Release',
    emoji: null,
    gitUrl: null,
    mode: null,
    model: null,
    variant: null,
    position: 'a0',
    archivedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    openCount: 1,
    totalCount: 1,
  },
};

describe('todo detail header', () => {
  it('reserves the list line under the surface title while the to-do loads', () => {
    query.isFetching = true;
    const renderer = renderScreen();

    expect(headers.rendered).toHaveLength(1);
    expect(headers.rendered[0]?.title).toBe('To-dos');
    expect(headers.rendered[0]?.titleNumberOfLines).toBe(2);
    expect(headers.rendered[0]?.reserveTitleSpace).toBe(true);
    expect(headers.rendered[0]?.reserveEyebrow).toBe(true);
    expect(headers.rendered[0]?.eyebrowPlaceholder).toBeTruthy();
    expect(headers.rendered[0]?.backFallback).toBe('/(app)/(tabs)/(2_agents)');
    renderer.unmount();
  });

  it('drops the list line on a not-found state', () => {
    query.isError = true;
    query.error = { data: { code: 'BAD_REQUEST' } };
    const renderer = renderScreen('not-a-seeded-item');

    expect(headers.rendered).toHaveLength(1);
    expect(headers.rendered[0]?.title).toBe('To-dos');
    expect(headers.rendered[0]?.reserveEyebrow).toBe(false);
    expect(headers.rendered[0]?.eyebrowPlaceholder).toBeUndefined();
    expect(headers.rendered[0]?.backFallback).toBe('/(app)/(tabs)/(2_agents)');
    renderer.unmount();
  });

  it('keeps the plain header when the read fails on the server', () => {
    query.isError = true;
    query.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const renderer = renderScreen();

    expect(headers.rendered).toHaveLength(1);
    expect(headers.rendered[0]?.title).toBe('To-dos');
    expect(headers.rendered[0]?.reserveEyebrow).toBe(false);
    expect(headers.rendered[0]?.eyebrowPlaceholder).toBeUndefined();
    renderer.unmount();
  });
});

function propOf(instance: TestRenderer.ReactTestInstance | undefined, key: string): unknown {
  if (!instance) {
    return undefined;
  }
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return instance.props[key];
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

describe('todo detail mutation scoping', () => {
  it('instantiates one item mutation hook and shares its controls with the detail actions', () => {
    query.data = DETAIL_TODO;
    const renderer = renderScreen();

    expect(mutations.calls).toBe(1);

    const notes = renderer.root.findAllByType('TodoNotesSection')[0];
    expect(propOf(notes, 'update')).toBe(mutations.update);

    const actions = renderer.root.findAllByType('TodoStartActions')[0];
    expect(propOf(actions, 'linkSession')).toBe(mutations.linkSession);
    expect(propOf(actions, 'todo')).toBe(DETAIL_TODO);

    const iconButton = renderer.root.findAllByType('IconButton')[0];
    act(() => {
      (propOf(iconButton, 'onPress') as () => void)();
    });
    expect(mutations.update.mutate).toHaveBeenCalledWith({ id: 'item-1', done: true });

    const donePrompt = renderer.root.findAllByType('Pressable')[0];
    act(() => {
      (propOf(donePrompt, 'onPress') as () => void)();
    });
    expect(mutations.update.mutate).toHaveBeenCalledWith({ id: 'item-1', done: true });
    renderer.unmount();
  });
});

function hasProp(instance: TestRenderer.ReactTestInstance | undefined, key: string): boolean {
  if (!instance) {
    return false;
  }
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return key in instance.props;
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

describe('todo detail error state', () => {
  it('reads an id the API refuses as not-found, centred and with no retry', () => {
    query.isError = true;
    query.error = { data: { code: 'BAD_REQUEST' } };
    const renderer = renderScreen('not-a-seeded-item');

    const error = renderer.root.findAllByType('QueryError')[0];
    expect(propOf(error, 'variant')).toBe('not-found');
    expect(propOf(error, 'onRetry')).toBeUndefined();
    // The state is the whole body under the header, so it takes the shared
    // centre placement instead of pinning to the top of the surface.
    expect(propOf(error, 'placement')).toBeUndefined();
    renderer.unmount();
  });

  it('keeps a read that failed on the server retryable on the same centred state', () => {
    query.isError = true;
    query.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const renderer = renderScreen();

    const error = renderer.root.findAllByType('QueryError')[0];
    expect(propOf(error, 'variant')).toBe('server');
    expect(typeof propOf(error, 'onRetry')).toBe('function');
    renderer.unmount();
  });
});

describe('todo detail relative time', () => {
  it('updates a linked session label at its bucket boundary without re-rendering the detail body', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    query.data = linkedTodo(new Date(BASE_TIME).toISOString());
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    const renderer = renderScreen();

    expect(headers.rendered).toHaveLength(1);
    expect(headers.rendered[0]?.title).toBe('Ship the release');
    const rows = renderer.root.findAll(node => node.type === TodoSessionRow);
    expect(rows).toHaveLength(1);
    expect(hasProp(rows[0], 'now')).toBe(false);
    expect(texts(renderer)).toContain(i18n.t('common.justNow'));
    const mountedHeaderRenders = headers.rendered.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(texts(renderer)).toContain(i18n.t('common.justNow'));
    expect(headers.rendered).toHaveLength(mountedHeaderRenders);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50_000);
    });
    expect(texts(renderer)).toContain('1 minute ago');
    expect(headers.rendered).toHaveLength(mountedHeaderRenders);
    expect(nowTicker.calls).toBe(0);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 10_000);
    expect(setIntervalSpy).not.toHaveBeenCalledWith(expect.any(Function), 60_000);
    renderer.unmount();
  });

  it('does not subscribe to a clock for an unparsable linked timestamp', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    query.data = linkedTodo('not-a-timestamp');
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    const renderer = renderScreen();

    expect(renderer.root.findAll(node => node.type === TodoSessionRow)).toHaveLength(1);
    expect(texts(renderer)).toContain('');
    expect(nowTicker.calls).toBe(0);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('does not subscribe to a clock for a named session row', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const data = linkedTodo(new Date(BASE_TIME).toISOString());
    const session = data.sessions[0];
    if (session) {
      session.title = 'Fix auth';
    }
    query.data = data;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    const renderer = renderScreen();

    expect(renderer.root.findAll(node => node.type === TodoSessionRow)).toHaveLength(1);
    expect(texts(renderer)).toContain('Fix auth');
    expect(texts(renderer)).not.toContain(i18n.t('common.justNow'));
    expect(nowTicker.calls).toBe(0);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    renderer.unmount();
  });
});
