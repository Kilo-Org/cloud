import { describe, expect, it } from '@jest/globals';
import { STORED_SESSION_ID_MAX_LENGTH } from '@kilocode/session-ingest-contracts';
import {
  arriveAtChatAddress,
  getActiveChatSessionId,
  getClosedWorktreeChatTabsStorageKey,
  getClosedWorktreeChatSessionIds,
  getLatestOpenChatSessionId,
  getLoadingChatControlSession,
  getNextOpenChatSessionId,
  getOpenWorktreeChatSessionIds,
  getWorkspaceControlSession,
  isRestoredDocumentNavigation,
  legacyWorkspaceTabImportBatches,
  reduceWorktreeChatTabs,
  requestChatNavigation,
  visibleChatTabIds,
  workspaceChatTabsState,
  type WorktreeChatTabsAction,
  type WorktreeChatTabsState,
} from './worktree-chat-tabs';
import {
  workspaceTabImportLimits,
  workspaceTabImportPayloadSchema,
} from '@/lib/cloud-agent/workspace-tab-contract';
import type { StoredSession } from './types';

describe('getWorkspaceControlSession', () => {
  const chat: StoredSession = {
    sessionId: 'session-a',
    cloudAgentSessionId: 'agent_a',
    worktreeId: 'worktree-a',
    repository: 'org/repo',
    prompt: '',
    mode: 'code',
    model: 'model',
    status: 'completed',
    createdAt: '',
    updatedAt: '',
    messages: [],
  };

  it('uses a saved cloud session even when all chat tabs are closed', () => {
    const state = reduceWorktreeChatTabs(createState(), {
      type: 'close',
      sessionId: chat.sessionId,
    });
    expect(getOpenWorktreeChatSessionIds([chat.sessionId], state.closedSessionIds)).toEqual([]);
    expect(getWorkspaceControlSession('worktree-a', [chat], [])).toBe(chat);
  });

  it('drives loading controls only from the requested chat itself', () => {
    const requested = { ...chat, sessionId: 'requested', cloudAgentSessionId: 'workspace_b' };
    expect(getLoadingChatControlSession('requested', [chat, requested], [])).toBe(requested);
    // A listed chat without a cloud session never borrows a sibling's controls.
    const unlinked = { ...requested, cloudAgentSessionId: null };
    expect(getLoadingChatControlSession('requested', [chat, unlinked], [])).toBeNull();
    expect(getLoadingChatControlSession('unlisted', [chat], [])).toBeNull();
    expect(getLoadingChatControlSession('requested', [requested], ['requested'])).toBeNull();
  });

  it('skips unprepared and deleting chats', () => {
    const unprepared = { ...chat, sessionId: 'unprepared', cloudAgentSessionId: null };
    const deleting = { ...chat, sessionId: 'deleting' };
    expect(
      getWorkspaceControlSession('worktree-a', [unprepared, deleting, chat], ['deleting'])
    ).toBe(chat);
  });

  it('does not reuse another workspace or a missing workspace', () => {
    expect(getWorkspaceControlSession('worktree-b', [chat], [])).toBeNull();
    expect(getWorkspaceControlSession(null, [chat], [])).toBeNull();
    expect(getWorkspaceControlSession('worktree-a', [], [])).toBeNull();
    expect(getWorkspaceControlSession('worktree-a', [chat], [chat.sessionId])).toBeNull();
  });
});

const openSessionIds = Object.freeze(['session-a', 'session-b', 'session-c']);
const worktreeId = 'worktree-a';

function createState(closedSessionIds: string[] = []): WorktreeChatTabsState {
  return { closedSessionIds, sessionOrderByWorktree: {} };
}

const replaceAction = {
  type: 'replace',
  worktreeId,
  oldSessionId: 'session-b',
  newSessionId: 'new-session',
  openSessionIds,
} satisfies WorktreeChatTabsAction;

describe('workspace summary tab projection', () => {
  const chat = (sessionId: string, lastActivityAt = '2026-01-01T00:00:00.000Z') => ({
    sessionId,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActivityAt,
  });
  const workspace = {
    worktreeId,
    openChats: [chat('a'), chat('b', '2026-01-02T00:00:00.000Z')],
    closedChats: [chat('newly-closed'), chat('older-closed')],
    latestOpenSessionId: 'b',
  };

  it('adapts newest-first server closures to the existing oldest-first boundary', () => {
    expect(workspaceChatTabsState([workspace])).toEqual({
      closedSessionIds: ['older-closed', 'newly-closed'],
      sessionOrderByWorktree: { [worktreeId]: ['a', 'b'] },
    });
  });

  it('reverses frozen newest-first closures without relying on toReversed', () => {
    const closedChats = Object.freeze([chat('newly-closed'), chat('older-closed')]);
    const frozenWorkspace = Object.freeze({
      worktreeId,
      openChats: Object.freeze([chat('a')]),
      closedChats,
      latestOpenSessionId: 'a',
    });

    withToReversedUnavailable(() => {
      expect(workspaceChatTabsState([frozenWorkspace])).toEqual({
        closedSessionIds: ['older-closed', 'newly-closed'],
        sessionOrderByWorktree: { [worktreeId]: ['a'] },
      });
    });

    expect(closedChats.map(chat => chat.sessionId)).toEqual(['newly-closed', 'older-closed']);
  });
});

function withToReversedUnavailable(run: () => void): void {
  const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, 'toReversed');
  Object.defineProperty(Array.prototype, 'toReversed', {
    value: undefined,
    configurable: true,
    writable: true,
  });
  try {
    run();
  } finally {
    if (descriptor) {
      Object.defineProperty(Array.prototype, 'toReversed', descriptor);
    } else {
      delete (Array.prototype as { toReversed?: unknown }).toReversed;
    }
  }
}

describe('legacy workspace tab import', () => {
  const validWorktree = 'worktree_11111111-1111-4111-8111-111111111111';

  it('drops invalid IDs and worktree keys without rejecting valid preferences', () => {
    expect(
      legacyWorkspaceTabImportBatches(
        JSON.stringify({
          closedSessionIds: ['', 'a', 'x'.repeat(STORED_SESSION_ID_MAX_LENGTH + 1), 'b'],
          sessionOrderByWorktree: { invalid: ['a'], [validWorktree]: ['', 'b', 'a'] },
        })
      )
    ).toEqual([
      {
        closedSessionIds: ['a', 'b'],
        sessionOrderByWorktree: { [validWorktree]: ['b', 'a'] },
      },
    ]);
  });

  it('keeps the newest closed preferences and bounds each imported order', () => {
    const ids = Array.from({ length: 10_010 }, (_, index) => `session-${index}`);
    const batches = legacyWorkspaceTabImportBatches(
      JSON.stringify({ closedSessionIds: ids, sessionOrderByWorktree: { [validWorktree]: ids } })
    );
    expect(batches[0]?.closedSessionIds).toEqual(ids.slice(-10_000));
    expect(batches[1]?.closedSessionIds).toEqual(ids.slice(0, 10));
    const orderBatches = batches.filter(
      batch => Object.keys(batch.sessionOrderByWorktree).length > 0
    );
    expect(
      orderBatches.every(
        batch =>
          batch.sessionOrderByWorktree[validWorktree]!.length <=
          workspaceTabImportLimits.maxOrderSessionIdsPerWorktree
      )
    ).toBe(true);
    const restoredOrder = orderBatches.flatMap(
      batch => batch.sessionOrderByWorktree[validWorktree] ?? []
    );
    expect(restoredOrder).toEqual(ids);
  });

  it('chunks oversized legacy imports without dropping closed tabs or workspace orders', () => {
    const closed = Array.from({ length: 10_005 }, (_, index) => `closed-${index}`);
    const orders = Object.fromEntries(
      Array.from({ length: 502 }, (_, index) => [
        `worktree_11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
        [`open-${index}`],
      ])
    );
    const batches = legacyWorkspaceTabImportBatches(
      JSON.stringify({ closedSessionIds: closed, sessionOrderByWorktree: orders })
    );
    expect(batches).toHaveLength(4);
    expect(batches[0]?.closedSessionIds).toEqual(closed.slice(-10_000));
    expect(batches[1]?.closedSessionIds).toEqual(closed.slice(0, 5));
    expect(Object.keys(batches[2]?.sessionOrderByWorktree ?? {})).toHaveLength(500);
    expect(Object.keys(batches[3]?.sessionOrderByWorktree ?? {})).toHaveLength(2);
  });

  it('uses the shared import and session-id bounds without splitting boundary input', () => {
    const closed = Array.from(
      { length: workspaceTabImportLimits.maxClosedSessionIds },
      (_, index) => `closed-${index}`
    );
    const batches = legacyWorkspaceTabImportBatches(
      JSON.stringify({ closedSessionIds: closed, sessionOrderByWorktree: {} })
    );
    expect(batches).toHaveLength(1);
    expect(batches[0]?.closedSessionIds).toEqual(closed);
    const overLimit = legacyWorkspaceTabImportBatches(
      JSON.stringify({
        closedSessionIds: [...closed, 'overflow'],
        sessionOrderByWorktree: {},
      })
    );
    expect(overLimit).toHaveLength(2);
    expect(overLimit[0]?.closedSessionIds).toHaveLength(
      workspaceTabImportLimits.maxClosedSessionIds
    );
    expect(overLimit[1]?.closedSessionIds).toEqual([closed[0]]);

    const maxId = 's'.repeat(STORED_SESSION_ID_MAX_LENGTH);
    expect(
      legacyWorkspaceTabImportBatches(
        JSON.stringify({ closedSessionIds: [maxId, `${maxId}s`], sessionOrderByWorktree: {} })
      )
    ).toEqual([{ closedSessionIds: [maxId], sessionOrderByWorktree: {} }]);
  });

  it('drops non-bindable session IDs so emitted batches satisfy the shared payload schema', () => {
    const invalidIds = ['bad\u0000id', 'lone\ud800surrogate'];
    const rawValue = JSON.stringify({
      closedSessionIds: [...invalidIds, 'valid-closed'],
      sessionOrderByWorktree: { [validWorktree]: [...invalidIds, 'valid-open'] },
    });
    const batches = legacyWorkspaceTabImportBatches(rawValue);
    expect(batches).toEqual([
      {
        closedSessionIds: ['valid-closed'],
        sessionOrderByWorktree: { [validWorktree]: ['valid-open'] },
      },
    ]);
    for (const batch of batches) {
      expect(workspaceTabImportPayloadSchema.safeParse(batch).success).toBe(true);
    }
  });

  it('handles compact summaries without openChats or closedChats during rolling deploys', () => {
    expect(
      workspaceChatTabsState([{ worktreeId: validWorktree, latestOpenSessionId: 'session-a' }])
    ).toEqual({
      closedSessionIds: [],
      sessionOrderByWorktree: { [validWorktree]: [] },
    });
  });
});

function visibleSessionIds(state: WorktreeChatTabsState, sessionIds: readonly string[]) {
  return getOpenWorktreeChatSessionIds(
    sessionIds,
    state.closedSessionIds,
    state.sessionOrderByWorktree[worktreeId]
  );
}

describe('worktree chat tabs', () => {
  it('closes a chat and reopens it without changing other closed tabs', () => {
    const closed = reduceWorktreeChatTabs(createState(['other-session']), {
      type: 'close',
      sessionId: 'session-a',
    });
    expect(closed.closedSessionIds).toEqual(['other-session', 'session-a']);
    expect(
      reduceWorktreeChatTabs(closed, { type: 'open', sessionId: 'session-a' }).closedSessionIds
    ).toEqual(['other-session']);
  });

  it('leaves the active chat open when a background chat closes', () => {
    const closed = reduceWorktreeChatTabs(createState(), {
      type: 'close',
      sessionId: 'session-b',
    });

    expect(visibleSessionIds(closed, openSessionIds)).toEqual(['session-a', 'session-c']);
  });

  it('replaces a chat by closing the old tab and reopening the new tab together', () => {
    const replaced = reduceWorktreeChatTabs(
      createState(['new-session', 'other-session']),
      replaceAction
    );

    expect(replaced.closedSessionIds).toEqual(['other-session', 'session-b']);
    expect(visibleSessionIds(replaced, [...openSessionIds, 'new-session'])).toEqual([
      'session-a',
      'new-session',
      'session-c',
    ]);
  });

  it.each<[string, string[]]>([
    ['session-a', ['new-session', 'session-b', 'session-c']],
    ['session-b', ['session-a', 'new-session', 'session-c']],
    ['session-c', ['session-a', 'session-b', 'new-session']],
  ])('keeps the replacement in the position of %s', (oldSessionId, expected) => {
    const replaced = reduceWorktreeChatTabs(createState(), { ...replaceAction, oldSessionId });

    expect(visibleSessionIds(replaced, [...openSessionIds, 'new-session'])).toEqual(expected);
    expect(replaced.closedSessionIds).toEqual([oldSessionId]);
  });

  it('keeps repeated replacements in the same position', () => {
    const replaced = reduceWorktreeChatTabs(createState(), replaceAction);
    const sessions = [...openSessionIds, 'new-session'];
    const replacedAgain = reduceWorktreeChatTabs(replaced, {
      ...replaceAction,
      oldSessionId: 'new-session',
      newSessionId: 'newer-session',
      openSessionIds: visibleSessionIds(replaced, sessions),
    });

    expect(visibleSessionIds(replacedAgain, [...sessions, 'newer-session'])).toEqual([
      'session-a',
      'newer-session',
      'session-c',
    ]);
    expect(replacedAgain.closedSessionIds).toEqual(['session-b', 'new-session']);
  });

  it('appends new chats without moving an earlier replacement', () => {
    const replaced = reduceWorktreeChatTabs(createState(), replaceAction);

    expect(
      visibleSessionIds(replaced, [...openSessionIds, 'new-session', 'appended-session'])
    ).toEqual(['session-a', 'new-session', 'session-c', 'appended-session']);
  });

  it('preserves the replacement order across refresh', () => {
    const replaced = reduceWorktreeChatTabs(createState(['other-session']), replaceAction);

    expect(visibleSessionIds(replaced, [...openSessionIds, 'new-session'])).toEqual([
      'session-a',
      'new-session',
      'session-c',
    ]);
  });

  it('does not duplicate a replacement already received from session events', () => {
    const replaced = reduceWorktreeChatTabs(createState(), {
      ...replaceAction,
      openSessionIds: [...openSessionIds, 'new-session'],
    });

    expect(visibleSessionIds(replaced, [...openSessionIds, 'new-session'])).toEqual([
      'session-a',
      'new-session',
      'session-c',
    ]);
  });

  it('preserves tabs closed while a replacement is being created', () => {
    const closed = reduceWorktreeChatTabs(createState(), {
      type: 'close',
      sessionId: 'session-c',
    });
    const replaced = reduceWorktreeChatTabs(closed, replaceAction);

    expect(visibleSessionIds(replaced, [...openSessionIds, 'new-session'])).toEqual([
      'session-a',
      'new-session',
    ]);
  });

  it('keeps another worktree order unchanged', () => {
    const otherOrder = ['other-b', 'other-a'];
    const replaced = reduceWorktreeChatTabs(
      { ...createState(), sessionOrderByWorktree: { 'worktree-other': otherOrder } },
      replaceAction
    );

    expect(replaced.sessionOrderByWorktree['worktree-other']).toBe(otherOrder);
    expect(
      getOpenWorktreeChatSessionIds(
        ['other-a', 'other-b'],
        replaced.closedSessionIds,
        replaced.sessionOrderByWorktree['worktree-other']
      )
    ).toEqual(otherOrder);
  });

  it('forgets a deleted worktree without changing other worktree preferences', () => {
    const initial = {
      closedSessionIds: ['session-a', 'other-session'],
      sessionOrderByWorktree: {
        'worktree-a': ['session-a', 'session-b'],
        'worktree-other': ['other-session'],
      },
    };
    const forgotten = reduceWorktreeChatTabs(initial, {
      type: 'forgetWorktree',
      worktreeId: 'worktree-a',
      sessionIds: ['session-a', 'session-b'],
    });

    expect(forgotten).toEqual({
      closedSessionIds: ['other-session'],
      sessionOrderByWorktree: { 'worktree-other': ['other-session'] },
    });
    expect(initial.sessionOrderByWorktree['worktree-a']).toEqual(['session-a', 'session-b']);
    expect(initial.closedSessionIds).toEqual(['session-a', 'other-session']);
  });

  it('allows reopening a replaced chat without moving the replacement', () => {
    const replaced = reduceWorktreeChatTabs(createState(), replaceAction);
    const reopened = reduceWorktreeChatTabs(replaced, { type: 'open', sessionId: 'session-b' });

    expect(visibleSessionIds(reopened, [...openSessionIds, 'new-session'])).toEqual([
      'session-a',
      'new-session',
      'session-c',
      'session-b',
    ]);
  });

  it('keeps a same-id replacement open even if it was closed', () => {
    const replaced = reduceWorktreeChatTabs(createState(['session-a', 'other-session']), {
      ...replaceAction,
      oldSessionId: 'session-a',
      newSessionId: 'session-a',
    });

    expect(replaced.closedSessionIds).toEqual(['other-session']);
    expect(replaced.sessionOrderByWorktree).toEqual({});
  });

  it('opens the replacement if the original tab is no longer in the list', () => {
    const replaced = reduceWorktreeChatTabs(createState(['session-b']), {
      ...replaceAction,
      openSessionIds: ['session-a', 'session-c'],
    });

    expect(visibleSessionIds(replaced, [...openSessionIds, 'new-session'])).toEqual([
      'session-a',
      'session-c',
      'new-session',
    ]);
  });

  it('treats repeated close, reopen, and replace actions as no-ops', () => {
    const closed = createState(['session-a']);
    const closeAction = { type: 'close', sessionId: 'session-a' } satisfies WorktreeChatTabsAction;
    const openAction = { type: 'open', sessionId: 'session-a' } satisfies WorktreeChatTabsAction;
    const opened = reduceWorktreeChatTabs(closed, openAction);
    const replaced = reduceWorktreeChatTabs(createState(), replaceAction);

    expect(reduceWorktreeChatTabs(closed, closeAction)).toBe(closed);
    expect(reduceWorktreeChatTabs(opened, openAction)).toBe(opened);
    expect(reduceWorktreeChatTabs(replaced, replaceAction)).toBe(replaced);
    expect(
      reduceWorktreeChatTabs(replaced, {
        ...replaceAction,
        openSessionIds: ['session-a', 'new-session', 'session-c'],
      })
    ).toBe(replaced);
    expect(
      reduceWorktreeChatTabs(opened, {
        ...replaceAction,
        oldSessionId: 'session-a',
        newSessionId: 'session-a',
      })
    ).toBe(opened);
  });

  it('ignores reopening a chat that is already open', () => {
    const closed = createState(['other-session']);
    expect(reduceWorktreeChatTabs(closed, { type: 'open', sessionId: 'session-a' })).toBe(closed);
  });

  it.each<WorktreeChatTabsAction>([
    { type: 'open', sessionId: 'session-a' },
    { type: 'close', sessionId: 'session-b' },
    replaceAction,
  ])('does not mutate the input for $type', action => {
    const state = createState(['session-a', 'other-session']);
    Object.freeze(state.closedSessionIds);
    Object.freeze(state.sessionOrderByWorktree);
    Object.freeze(state);

    reduceWorktreeChatTabs(state, action);

    expect(state).toEqual(createState(['session-a', 'other-session']));
  });
});

describe('getOpenWorktreeChatSessionIds', () => {
  it('keeps the session order when no replacement order is stored', () => {
    expect(getOpenWorktreeChatSessionIds(openSessionIds, ['session-b'])).toEqual([
      'session-a',
      'session-c',
    ]);
  });

  it('ignores deleted, unknown, and closed sessions and duplicate order entries', () => {
    expect(
      getOpenWorktreeChatSessionIds(
        openSessionIds,
        ['session-b'],
        ['foreign-session', 'session-c', 'session-b', 'session-c']
      )
    ).toEqual(['session-c', 'session-a']);
  });
});

describe('getClosedWorktreeChatSessionIds', () => {
  it('orders by the latest close rather than session creation or activity', () => {
    expect(
      getClosedWorktreeChatSessionIds(openSessionIds, ['session-c', 'foreign-session', 'session-a'])
    ).toEqual(['session-a', 'session-c']);
  });

  it('moves a reopened and reclosed session to the top and preserves the order on refresh', () => {
    const reopened = reduceWorktreeChatTabs(createState(['session-b', 'session-c']), {
      type: 'open',
      sessionId: 'session-b',
    });
    const reclosed = reduceWorktreeChatTabs(reopened, { type: 'close', sessionId: 'session-b' });

    expect(getClosedWorktreeChatSessionIds(openSessionIds, reclosed.closedSessionIds)).toEqual([
      'session-b',
      'session-c',
    ]);
  });

  it('reverses and filters frozen closed ids without relying on toReversed', () => {
    const closedSessionIds = Object.freeze(['session-c', 'foreign-session', 'session-a']);
    const sessionIds = Object.freeze([...openSessionIds]);

    withToReversedUnavailable(() => {
      expect(getClosedWorktreeChatSessionIds(sessionIds, closedSessionIds)).toEqual([
        'session-a',
        'session-c',
      ]);
    });

    expect(closedSessionIds).toEqual(['session-c', 'foreign-session', 'session-a']);
  });
});

describe('visibleChatTabIds', () => {
  const chatIds = Array.from({ length: 76 }, (_, index) => `chat-${index + 1}`);
  const firstPage = chatIds.slice(0, 50);

  it.each([
    { pages: 'the first page and direct lookup', openIds: [...firstPage, 'chat-76'] },
    { pages: 'all pages', openIds: chatIds },
  ])('selects the same visible neighbor with $pages', ({ openIds }) => {
    const visible = visibleChatTabIds(openIds, 'chat-76');

    expect(visible).toEqual([...firstPage.slice(0, 49), 'chat-76']);
    expect(getNextOpenChatSessionId(visible, 'chat-76')).toBe('chat-49');
  });

  it('keeps the first page in order when the active chat is already visible', () => {
    const visible = visibleChatTabIds(chatIds, 'chat-50');

    expect(visible).toEqual(firstPage);
    expect(getNextOpenChatSessionId(visible, 'chat-50')).toBe('chat-49');
  });

  it('selects the next visible chat when the first closes', () => {
    expect(getNextOpenChatSessionId(visibleChatTabIds(chatIds, 'chat-1'), 'chat-1')).toBe('chat-2');
  });

  it('returns null when the only visible chat closes', () => {
    expect(getNextOpenChatSessionId(visibleChatTabIds(['chat-1'], 'chat-1'), 'chat-1')).toBeNull();
  });
});

describe('getNextOpenChatSessionId', () => {
  it('selects the first remaining chat when closing the first tab', () => {
    expect(getNextOpenChatSessionId(openSessionIds, 'session-a')).toBe('session-b');
  });

  it('selects the adjacent previous chat when closing a middle tab', () => {
    expect(getNextOpenChatSessionId(openSessionIds, 'session-b')).toBe('session-a');
  });

  it('selects the adjacent previous chat when closing the last tab', () => {
    expect(getNextOpenChatSessionId(openSessionIds, 'session-c')).toBe('session-b');
  });

  it('uses the displayed neighbor after a replacement', () => {
    const replaced = reduceWorktreeChatTabs(createState(), replaceAction);
    const visibleIds = visibleSessionIds(replaced, [...openSessionIds, 'new-session']);

    expect(getNextOpenChatSessionId(visibleIds, 'session-c')).toBe('new-session');
  });

  it('returns null when the final open chat closes', () => {
    expect(getNextOpenChatSessionId(['session-a'], 'session-a')).toBeNull();
  });

  it('ignores a chat outside the open tabs and an empty tab list', () => {
    expect(getNextOpenChatSessionId(openSessionIds, 'unrelated-session')).toBeNull();
    expect(getNextOpenChatSessionId([], 'session-a')).toBeNull();
  });

  it('does not mutate or reorder the open tab list', () => {
    getNextOpenChatSessionId(openSessionIds, 'session-b');

    expect(openSessionIds).toEqual(['session-a', 'session-b', 'session-c']);
  });
});

describe('getLatestOpenChatSessionId', () => {
  it('skips closed chats, even the most recently updated one', () => {
    expect(getLatestOpenChatSessionId(['session-c', 'session-b', 'session-a'], ['session-c'])).toBe(
      'session-b'
    );
  });

  it('returns null when every chat is closed', () => {
    expect(getLatestOpenChatSessionId(['session-b', 'session-a'], ['session-a', 'session-b'])).toBe(
      null
    );
    expect(getLatestOpenChatSessionId([], [])).toBeNull();
  });
});

describe('isRestoredDocumentNavigation', () => {
  const url = 'https://app.kilo.ai/cloud/chat?sessionId=session-a';

  it.each(['reload', 'back_forward'])('treats a %s of the current address as restored', type => {
    expect(isRestoredDocumentNavigation({ name: url, type }, url, false)).toBe(true);
  });

  it('treats a revived discarded document as restored', () => {
    expect(isRestoredDocumentNavigation({ name: url, type: 'navigate' }, url, true)).toBe(true);
  });

  it('treats an opened link as a request to open the chat', () => {
    expect(isRestoredDocumentNavigation({ name: url, type: 'navigate' }, url, false)).toBe(false);
  });

  it('ignores a document that loaded another address before navigating here', () => {
    expect(
      isRestoredDocumentNavigation(
        { name: 'https://app.kilo.ai/cloud/sessions', type: 'reload' },
        url,
        true
      )
    ).toBe(false);
    expect(isRestoredDocumentNavigation(undefined, url, true)).toBe(false);
  });
});

describe('pending chat navigation', () => {
  it('keeps a tab closed when it closes before the router shows it', () => {
    let pending = requestChatNavigation(null, 'session-b');
    expect(getActiveChatSessionId(pending, 'session-a')).toBe('session-b');

    pending = requestChatNavigation(pending, 'session-c');
    const transient = arriveAtChatAddress(pending, 'session-b');
    expect(transient.requestedHere).toBe(true);
    expect(getActiveChatSessionId(transient.pending, 'session-b')).toBe('session-c');

    const arrived = arriveAtChatAddress(transient.pending, 'session-c');
    expect(arrived).toEqual({ pending: null, requestedHere: true });
  });

  it('treats an address this window did not request as an explicit open', () => {
    expect(arriveAtChatAddress(null, 'session-a')).toEqual({
      pending: null,
      requestedHere: false,
    });
    const pending = requestChatNavigation(null, 'session-b');
    expect(arriveAtChatAddress(pending, 'session-z')).toEqual({
      pending: null,
      requestedHere: false,
    });
  });

  it('settles a navigation to the worktree view', () => {
    const pending = requestChatNavigation(null, null);
    expect(getActiveChatSessionId(pending, 'session-a')).toBeNull();
    expect(arriveAtChatAddress(pending, null)).toEqual({ pending: null, requestedHere: true });
  });

  it('uses the shown chat when nothing is pending', () => {
    expect(getActiveChatSessionId(null, 'session-a')).toBe('session-a');
  });
});

describe('getClosedWorktreeChatTabsStorageKey', () => {
  it.each([null, undefined, ''])('does not persist without a user id: %s', userId => {
    expect(getClosedWorktreeChatTabsStorageKey(userId)).toBeNull();
    expect(getClosedWorktreeChatTabsStorageKey(userId, 'org-a')).toBeNull();
  });

  it('uses distinct stable keys for each user and organization scope', () => {
    const keys = [
      getClosedWorktreeChatTabsStorageKey('user-a'),
      getClosedWorktreeChatTabsStorageKey('user-b'),
      getClosedWorktreeChatTabsStorageKey('user-a', 'org-a'),
      getClosedWorktreeChatTabsStorageKey('user-a', 'org-b'),
      getClosedWorktreeChatTabsStorageKey('user-b', 'org-a'),
      getClosedWorktreeChatTabsStorageKey('user-a', 'personal'),
    ];

    expect(keys).not.toContain(null);
    expect(new Set(keys).size).toBe(keys.length);
    expect(getClosedWorktreeChatTabsStorageKey('user-a')).toBe(keys[0]);
    expect(getClosedWorktreeChatTabsStorageKey('user-a', 'org-a')).toBe(keys[2]);
  });

  it('prevents delimiters inside ids from colliding across scopes', () => {
    expect(getClosedWorktreeChatTabsStorageKey('user-a:organization:org-a', 'org-b')).not.toBe(
      getClosedWorktreeChatTabsStorageKey('user-a', 'org-a:organization:org-b')
    );
    expect(getClosedWorktreeChatTabsStorageKey('user:a', 'org-a')).not.toBe(
      getClosedWorktreeChatTabsStorageKey('user%3Aa', 'org-a')
    );
  });
});
