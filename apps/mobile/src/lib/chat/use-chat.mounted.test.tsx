/* eslint-disable typescript-eslint/no-deprecated -- the DOM-free `test-renderer` mounts React trees under vitest (see src/test/render-with-providers.tsx) */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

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
  titledByAsked: vi.fn((rows: unknown[]) => Promise.resolve(rows)),
}));
vi.mock('./store', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    deleteChat: vi.fn(),
    listChats: vi.fn(() => []),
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

function mountList(latest: { value: ListHook | null }) {
  function Harness() {
    latest.value = useChatList(null);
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
