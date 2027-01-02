import { beforeEach, describe, expect, it, vi } from 'vitest';

import { linkStartedTodoSession } from './todo-session-link';

const mocks = vi.hoisted(() => ({
  linkSession: vi.fn(),
  rename: vi.fn(),
  invalidateTodoQueries: vi.fn(),
  invalidateAgentSessionQueries: vi.fn(),
  rememberUserSessionTitle: vi.fn(),
  toastError: vi.fn(),
  announceForAccessibility: vi.fn(),
}));

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    todos: { items: { linkSession: { mutate: mocks.linkSession } } },
    cliSessionsV2: { rename: { mutate: mocks.rename } },
  },
}));
vi.mock('sonner-native', () => ({ toast: { error: mocks.toastError } }));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: mocks.announceForAccessibility },
}));
vi.mock('@/lib/hooks/use-todos', () => ({
  invalidateTodoQueries: mocks.invalidateTodoQueries,
}));
vi.mock('@/lib/agent-session-cache', () => ({
  invalidateAgentSessionQueries: mocks.invalidateAgentSessionQueries,
}));
vi.mock('@/components/agents/session-detail-rename-state', () => ({
  rememberUserSessionTitle: mocks.rememberUserSessionTitle,
  SESSION_TITLE_MAX_LENGTH: 100,
}));
vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- test stubs are passed through without touching query client internals
const queryClient = {} as never;
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- test stubs are passed through without touching trpc internals
const trpc = {} as never;

function input(
  title: string | undefined = 'Buy milk',
  overrides: { refreshSessions?: boolean } = {}
) {
  return {
    queryClient,
    trpc,
    todoId: 'todo-1',
    sessionId: 'session-1',
    title,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.linkSession.mockResolvedValue({ listId: 'list-1' });
  mocks.rename.mockResolvedValue(undefined);
  mocks.invalidateTodoQueries.mockResolvedValue(undefined);
  mocks.invalidateAgentSessionQueries.mockResolvedValue(undefined);
});

describe('linkStartedTodoSession', () => {
  it('renames without waiting for the todo refetch and stays pending until it settles', async () => {
    const todoRefetch = Promise.withResolvers<undefined>();
    mocks.invalidateTodoQueries.mockReturnValue(todoRefetch.promise);

    let settled = false;
    const linking = (async () => {
      await linkStartedTodoSession(input());
      settled = true;
    })();
    await vi.waitFor(() => {
      expect(mocks.rename).toHaveBeenCalledWith({
        session_id: 'session-1',
        title: 'Buy milk',
      });
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    todoRefetch.resolve(undefined);
    await linking;
    expect(settled).toBe(true);
    expect(mocks.rememberUserSessionTitle).toHaveBeenCalledWith('session-1', 'Buy milk');
    expect(mocks.invalidateAgentSessionQueries).toHaveBeenCalledWith(queryClient, trpc);
  });

  it('refreshes the linked list and session without renaming when the title is blank', async () => {
    await linkStartedTodoSession(input('   '));

    expect(mocks.invalidateTodoQueries).toHaveBeenCalledWith(queryClient, trpc, {
      kind: 'items.linkSession',
      listId: 'list-1',
      itemId: 'todo-1',
      sessionId: 'session-1',
    });
    expect(mocks.rename).not.toHaveBeenCalled();
    expect(mocks.rememberUserSessionTitle).not.toHaveBeenCalled();
  });

  it('leaves the session refresh to a caller that coordinates it', async () => {
    await linkStartedTodoSession(input('Buy milk', { refreshSessions: false }));

    expect(mocks.rename).toHaveBeenCalledWith({
      session_id: 'session-1',
      title: 'Buy milk',
    });
    expect(mocks.rememberUserSessionTitle).toHaveBeenCalledWith('session-1', 'Buy milk');
    expect(mocks.invalidateAgentSessionQueries).not.toHaveBeenCalled();
    expect(mocks.invalidateTodoQueries).toHaveBeenCalledWith(queryClient, trpc, {
      kind: 'items.linkSession',
      listId: 'list-1',
      itemId: 'todo-1',
      sessionId: 'session-1',
    });
  });

  it('reports a failed rename and still refreshes todo data before returning', async () => {
    mocks.rename.mockRejectedValue(new Error('rename refused'));

    await linkStartedTodoSession(input());

    expect(mocks.toastError.mock.calls[0]?.[0]).toBe('rename refused');
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith('rename refused');
    expect(mocks.invalidateAgentSessionQueries).not.toHaveBeenCalled();
    expect(mocks.invalidateTodoQueries).toHaveBeenCalledOnce();
  });

  it('announces a failed session link after the single retry', async () => {
    mocks.linkSession.mockRejectedValue(new Error('link refused'));

    await linkStartedTodoSession(input());

    expect(mocks.linkSession).toHaveBeenCalledTimes(2);
    expect(mocks.toastError.mock.calls[0]?.[0]).toBe('todos.item.linkFailed');
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith('todos.item.linkFailed');
    expect(mocks.rename).not.toHaveBeenCalled();
  });
});
