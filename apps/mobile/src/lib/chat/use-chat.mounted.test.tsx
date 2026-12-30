/* eslint-disable typescript-eslint/no-deprecated -- the DOM-free `test-renderer` mounts React trees under vitest (see src/test/render-with-providers.tsx) */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { chatPlaceOf } from './scope';
import { forgetState, moveState } from './state';
import { useChatList, useChatSummary } from './use-chat';

const mock = vi.hoisted(() => {
  const database = { tag: 'database' };
  const gate = {
    pending: null as null | {
      promise: Promise<typeof database>;
      resolve: (value: typeof database) => void;
    },
  };
  return {
    database,
    gate,
    listChatsPage: vi.fn(),
    titledByAsked: vi.fn(),
    renameChat: vi.fn(),
    releaseChat: vi.fn(() => Promise.resolve(undefined)),
    forgetQuestions: vi.fn(() => Promise.resolve(undefined)),
    prepareChats: vi.fn(() => Promise.resolve(undefined)),
  };
});

vi.mock('@/lib/persist/encrypted-kv', () => ({
  encryptedDatabase: vi.fn(() => {
    const held = mock.gate.pending;
    if (held !== null) {
      mock.gate.pending = null;
      return held.promise;
    }
    return Promise.resolve(mock.database);
  }),
}));
vi.mock('@/lib/context-scope', () => ({
  getAuthenticatedOwner: () => null,
  subscribeAuthenticatedOwner: () => () => undefined,
}));
vi.mock('@/lib/hooks/use-restored-account-id', () => ({ useRestoredAccountId: () => null }));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: null }),
}));
vi.mock('./registry', () => ({
  enterChat: vi.fn(() => Promise.resolve(undefined)),
  prepareChats: mock.prepareChats,
  releaseChat: mock.releaseChat,
  retryChat: vi.fn(() => Promise.resolve(undefined)),
  say: vi.fn(() => Promise.resolve(undefined)),
  startChat: vi.fn(() => Promise.resolve('')),
  stopChat: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('./pending', () => ({
  forgetQuestions: mock.forgetQuestions,
  titledByAsked: mock.titledByAsked,
}));
vi.mock('./store', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    deleteChat: vi.fn(),
    listChats: vi.fn(() => []),
    listChatsPage: mock.listChatsPage,
    renameChat: mock.renameChat,
    summaryOfChat: vi.fn(() => null),
  };
});

/** Hold the database open so a session move can land before it answers. */
function holdDatabaseOpen(): () => void {
  const { promise, resolve } = Promise.withResolvers<typeof mock.database>();
  mock.gate.pending = { promise, resolve };
  return () => {
    resolve(mock.database);
  };
}

type ListHook = ReturnType<typeof useChatList>;
type SummaryHook = ReturnType<typeof useChatSummary>;

function mountList(
  latest: { value: ListHook | null },
  place: ReturnType<typeof chatPlaceOf> = null
) {
  function Harness() {
    latest.value = useChatList(place);
    return null;
  }
  return renderWithProviders(createElement(Harness));
}

function mountSummary(latest: { value: SummaryHook | null }, sessionId: string) {
  function Harness() {
    latest.value = useChatSummary(null, sessionId);
    return null;
  }
  return renderWithProviders(createElement(Harness));
}

describe('chat rename resolves the session after the database opens', () => {
  beforeEach(() => {
    mock.renameChat.mockClear();
    mock.gate.pending = null;
  });

  afterEach(() => {
    forgetState('list-new');
    forgetState('list-old');
    forgetState('summary-new');
    forgetState('summary-old');
  });

  it('renames the chat onto the session it moved to while the database was opening', async () => {
    const latest: { value: ListHook | null } = { value: null };
    const { queryClient, unmount } = await mountList(latest);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const release = holdDatabaseOpen();

    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = latest.value?.rename('list-old', 'Renamed') ?? Promise.resolve();
    });
    moveState('list-old', 'list-new');
    await act(async () => {
      release();
      await pending;
    });

    expect(mock.renameChat).toHaveBeenCalledWith(mock.database, 'list-new', 'Renamed');
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['chat-summary', '', 'list-new'],
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['chats', ''] });
    unmount();
  });

  it('invalidates the moved session summary from the chat summary rename', async () => {
    const latest: { value: SummaryHook | null } = { value: null };
    const { queryClient, unmount } = await mountSummary(latest, 'summary-old');
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const release = holdDatabaseOpen();

    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = latest.value?.rename('summary-old', 'Renamed') ?? Promise.resolve();
    });
    moveState('summary-old', 'summary-new');
    await act(async () => {
      release();
      await pending;
    });

    expect(mock.renameChat).toHaveBeenCalledWith(mock.database, 'summary-new', 'Renamed');
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['chat-summary', '', 'summary-new'],
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['chats', ''] });
    unmount();
  });
});

describe('chat list next-page merge', () => {
  beforeEach(() => {
    mock.gate.pending = null;
    mock.listChatsPage.mockReset();
    mock.titledByAsked.mockReset();
    mock.renameChat.mockReset();
  });

  it('discards a next page superseded by a rename before it lands', async () => {
    const place = chatPlaceOf('paging-user', null);
    expect(place).not.toBeNull();
    if (place === null) {
      return;
    }
    let currentTitle = 'Old';
    const cursor = { updatedAt: 200, rowId: 2 };
    const summary = (
      sessionId: string,
      title: string,
      at: { updatedAt: number; rowId: number }
    ) => ({
      sessionId,
      model: 'model',
      title,
      preview: '',
      updatedAt: at.updatedAt,
      cursor: at,
    });
    const titledNextPage = Promise.withResolvers<ReturnType<typeof summary>[]>();
    let titledCalls = 0;
    mock.titledByAsked.mockImplementation((rows: ReturnType<typeof summary>[]) => {
      titledCalls += 1;
      if (titledCalls === 2) {
        return titledNextPage.promise;
      }
      return Promise.resolve(rows);
    });
    mock.listChatsPage.mockImplementation(
      (_db: unknown, _scope: string, options?: { cursor?: unknown }) => {
        if (options?.cursor !== undefined) {
          return {
            chats: [
              summary('chat-a', 'Old', cursor),
              summary('chat-b', 'Other', { updatedAt: 100, rowId: 1 }),
            ],
            nextCursor: null,
          };
        }
        return {
          chats: [summary('chat-a', currentTitle, cursor)],
          nextCursor: cursor,
        };
      }
    );
    mock.renameChat.mockImplementationOnce(() => {
      currentTitle = 'New';
    });

    const latest: { value: ListHook | null } = { value: null };
    const { unmount } = await mountList(latest, place);
    await vi.waitFor(() => {
      expect(latest.value?.chats).toHaveLength(1);
    });

    await act(async () => {
      latest.value?.loadMore?.();
      await vi.waitFor(() => {
        expect(mock.listChatsPage).toHaveBeenCalledTimes(2);
      });
    });

    await act(async () => {
      await latest.value?.rename('chat-a', 'New');
    });

    act(() => {
      titledNextPage.resolve([
        summary('chat-a', 'Old', cursor),
        summary('chat-b', 'Other', { updatedAt: 100, rowId: 1 }),
      ]);
    });
    await vi.waitFor(() => {
      expect(latest.value?.isLoadingMore).toBe(false);
    });

    expect(latest.value?.chats.map(chat => chat.sessionId)).toEqual(['chat-a']);
    expect(latest.value?.chats[0]?.title).toBe('New');
    unmount();
  });
});
