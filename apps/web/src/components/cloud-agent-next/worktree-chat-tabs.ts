import { z } from 'zod';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import type { StoredSession } from './types';

export function getWorkspaceControlSession(
  worktreeId: string | null,
  chats: readonly StoredSession[],
  deletingSessionIds: readonly string[]
): StoredSession | null {
  return (
    chats.find(
      chat =>
        worktreeId !== null &&
        chat.worktreeId === worktreeId &&
        Boolean(chat.cloudAgentSessionId) &&
        !deletingSessionIds.includes(chat.sessionId)
    ) ?? null
  );
}

/** The chats of a worktree share its branch, so any chat that stored it names it. */
export function getWorktreeBranch(
  worktreeId: string | null,
  chats: readonly StoredSession[]
): string | null {
  if (worktreeId === null) return null;
  return chats.find(chat => chat.worktreeId === worktreeId && chat.branch)?.branch ?? null;
}

/**
 * The requested chat's stored row, which drives the worktree controls while its
 * session loads, so the controls stay in place across chat switches.
 */
export function getLoadingChatControlSession(
  sessionId: string,
  chats: readonly StoredSession[],
  deletingSessionIds: readonly string[]
): StoredSession | null {
  return (
    chats.find(
      chat =>
        chat.sessionId === sessionId &&
        Boolean(chat.cloudAgentSessionId) &&
        !deletingSessionIds.includes(chat.sessionId)
    ) ?? null
  );
}

/**
 * The chat whose cloud session drives the worktree controls. A loaded chat
 * drives them itself (null). While the requested chat loads, its stored row
 * does. A chat created here has no cloud session yet, so its source chat, or
 * else the worktree's control chat, stands in until it loads.
 */
export function resolveWorkspaceControlSession({
  requestedSessionId,
  requestedSessionLoaded,
  local,
  worktreeId,
  chats,
  deletingSessionIds,
}: {
  requestedSessionId: string | null;
  requestedSessionLoaded: boolean;
  /** Set when the requested chat was created here. */
  local: { sourceSessionId: string | null } | null;
  worktreeId: string | null;
  chats: readonly StoredSession[];
  deletingSessionIds: readonly string[];
}): StoredSession | null {
  if (!requestedSessionId) return getWorkspaceControlSession(worktreeId, chats, deletingSessionIds);
  if (requestedSessionLoaded) return null;
  const stored = getLoadingChatControlSession(requestedSessionId, chats, deletingSessionIds);
  if (stored || !local) return stored;
  return (
    (local.sourceSessionId &&
      getLoadingChatControlSession(local.sourceSessionId, chats, deletingSessionIds)) ||
    getWorkspaceControlSession(worktreeId, chats, deletingSessionIds)
  );
}

const CLOSED_WORKTREE_CHAT_TABS_STORAGE_KEY_PREFIX = 'cloud-agent:closed-worktree-chat-tabs';

const sessionIdsSchema = z.array(z.string()).transform(sessionIds => [...new Set(sessionIds)]);
const worktreeChatTabsSchema = z.object({
  closedSessionIds: sessionIdsSchema,
  sessionOrderByWorktree: z.record(z.string(), sessionIdsSchema),
});

export type WorktreeChatTabsState = z.infer<typeof worktreeChatTabsSchema>;

export type WorktreeChatTabsAction =
  | { type: 'open'; sessionId: string }
  | { type: 'close'; sessionId: string }
  | { type: 'forgetWorktree'; worktreeId: string; sessionIds: readonly string[] }
  | {
      type: 'reorder';
      worktreeId: string;
      sessionId: string;
      beforeSessionId: string | null;
      openSessionIds: readonly string[];
    }
  | {
      type: 'replace';
      worktreeId: string;
      oldSessionId: string;
      newSessionId: string;
      openSessionIds: readonly string[];
    };

export function getClosedWorktreeChatTabsStorageKey(
  userId: string | null | undefined,
  organizationId?: string
): string | null {
  if (!userId) return null;

  const scope = organizationId ? `organization:${encodeURIComponent(organizationId)}` : 'personal';
  return `${CLOSED_WORKTREE_CHAT_TABS_STORAGE_KEY_PREFIX}:user:${encodeURIComponent(userId)}:${scope}`;
}

export function parseWorktreeChatTabs(rawValue: string | null): WorktreeChatTabsState {
  const emptyState: WorktreeChatTabsState = { closedSessionIds: [], sessionOrderByWorktree: {} };
  if (!rawValue) return emptyState;

  try {
    const parsed: unknown = JSON.parse(rawValue);
    const result = worktreeChatTabsSchema.safeParse(
      Array.isArray(parsed) ? { closedSessionIds: parsed, sessionOrderByWorktree: {} } : parsed
    );
    return result.success ? result.data : emptyState;
  } catch {
    return emptyState;
  }
}

export function legacyWorkspaceTabImport(rawValue: string): WorktreeChatTabsState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    return { closedSessionIds: [], sessionOrderByWorktree: {} };
  }
  const result = z
    .object({
      closedSessionIds: z.array(z.unknown()).catch([]),
      sessionOrderByWorktree: z.record(z.string(), z.array(z.unknown()).catch([])).catch({}),
    })
    .safeParse(Array.isArray(parsed) ? { closedSessionIds: parsed } : parsed);
  if (!result.success) return { closedSessionIds: [], sessionOrderByWorktree: {} };
  const tabs = result.data;
  const validId = (id: unknown): id is string =>
    typeof id === 'string' && id.length > 0 && id.length <= 200;
  let remainingOrderIds = 10_000;
  const orders = Object.entries(tabs.sessionOrderByWorktree)
    .flatMap(([id, order]) => {
      if (!cloudAgentWorktreeIdSchema.safeParse(id).success || remainingOrderIds === 0) return [];
      const sessionIds = [...new Set(order.filter(validId))].slice(
        0,
        Math.min(2_000, remainingOrderIds)
      );
      remainingOrderIds -= sessionIds.length;
      return [[id, sessionIds] as const];
    })
    .slice(0, 500);
  return {
    closedSessionIds: [...new Set(tabs.closedSessionIds.filter(validId).toReversed())]
      .slice(0, 10_000)
      .toReversed(),
    sessionOrderByWorktree: Object.fromEntries(orders),
  };
}

const LEGACY_IMPORT_MAX_CLOSED = 10_000;
const LEGACY_IMPORT_MAX_WORKTREES = 500;
const LEGACY_IMPORT_MAX_ORDER_PER_WORKTREE = 2_000;
const LEGACY_IMPORT_MAX_TOTAL_ORDER = 10_000;

export function legacyWorkspaceTabImportBatches(rawValue: string): WorktreeChatTabsState[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    return [];
  }
  const result = z
    .object({
      closedSessionIds: z.array(z.unknown()).catch([]),
      sessionOrderByWorktree: z.record(z.string(), z.array(z.unknown()).catch([])).catch({}),
    })
    .safeParse(Array.isArray(parsed) ? { closedSessionIds: parsed } : parsed);
  if (!result.success) return [];
  const tabs = result.data;
  const validId = (id: unknown): id is string =>
    typeof id === 'string' && id.length > 0 && id.length <= 200;
  const closedSessionIds = [
    ...new Set(tabs.closedSessionIds.filter(validId).toReversed()),
  ].toReversed();
  const orderEntries = Object.entries(tabs.sessionOrderByWorktree).flatMap(([id, order]) => {
    if (!cloudAgentWorktreeIdSchema.safeParse(id).success) return [];
    const sessionIds = [...new Set(order.filter(validId))];
    return sessionIds.length > 0 ? [[id, sessionIds] as const] : [];
  });
  if (closedSessionIds.length === 0 && orderEntries.length === 0) return [];

  const totalOrderIds = orderEntries.reduce((count, [, ids]) => count + ids.length, 0);
  if (
    closedSessionIds.length <= LEGACY_IMPORT_MAX_CLOSED &&
    orderEntries.length <= LEGACY_IMPORT_MAX_WORKTREES &&
    totalOrderIds <= LEGACY_IMPORT_MAX_TOTAL_ORDER &&
    orderEntries.every(([, ids]) => ids.length <= LEGACY_IMPORT_MAX_ORDER_PER_WORKTREE)
  ) {
    return [{ closedSessionIds, sessionOrderByWorktree: Object.fromEntries(orderEntries) }];
  }

  const batches: WorktreeChatTabsState[] = [];
  // Import closed IDs newest-first by chunk so server reverse+append preserves exact order.
  for (let end = closedSessionIds.length; end > 0; end -= LEGACY_IMPORT_MAX_CLOSED) {
    batches.push({
      closedSessionIds: closedSessionIds.slice(Math.max(0, end - LEGACY_IMPORT_MAX_CLOSED), end),
      sessionOrderByWorktree: {},
    });
  }

  let currentOrders: Record<string, string[]> = {};
  let currentWorktreeCount = 0;
  let currentOrderCount = 0;
  const flushOrders = () => {
    if (currentWorktreeCount === 0) return;
    batches.push({ closedSessionIds: [], sessionOrderByWorktree: currentOrders });
    currentOrders = {};
    currentWorktreeCount = 0;
    currentOrderCount = 0;
  };
  for (const [worktreeId, sessionIds] of orderEntries) {
    let offset = 0;
    while (offset < sessionIds.length) {
      const remainingTotal = LEGACY_IMPORT_MAX_TOTAL_ORDER - currentOrderCount;
      if (currentWorktreeCount >= LEGACY_IMPORT_MAX_WORKTREES || remainingTotal === 0) {
        flushOrders();
      }
      const capacity = Math.min(
        LEGACY_IMPORT_MAX_ORDER_PER_WORKTREE,
        LEGACY_IMPORT_MAX_TOTAL_ORDER - currentOrderCount
      );
      const slice = sessionIds.slice(offset, offset + capacity);
      currentOrders[worktreeId] = slice;
      currentWorktreeCount += 1;
      currentOrderCount += slice.length;
      offset += slice.length;
      if (offset < sessionIds.length) flushOrders();
    }
  }
  flushOrders();
  return batches;
}

export function reduceWorktreeChatTabs(
  state: WorktreeChatTabsState,
  action: WorktreeChatTabsAction
): WorktreeChatTabsState {
  switch (action.type) {
    case 'open':
      return state.closedSessionIds.includes(action.sessionId)
        ? {
            ...state,
            closedSessionIds: state.closedSessionIds.filter(
              sessionId => sessionId !== action.sessionId
            ),
          }
        : state;
    case 'close':
      return state.closedSessionIds.includes(action.sessionId)
        ? state
        : { ...state, closedSessionIds: [...state.closedSessionIds, action.sessionId] };
    case 'forgetWorktree': {
      const deletedIds = new Set(action.sessionIds);
      const sessionOrderByWorktree = { ...state.sessionOrderByWorktree };
      delete sessionOrderByWorktree[action.worktreeId];
      return {
        closedSessionIds: state.closedSessionIds.filter(sessionId => !deletedIds.has(sessionId)),
        sessionOrderByWorktree,
      };
    }
    case 'reorder': {
      if (action.beforeSessionId === action.sessionId) return state;
      const order = getOpenWorktreeChatSessionIds(
        action.openSessionIds,
        state.closedSessionIds,
        state.sessionOrderByWorktree[action.worktreeId]
      ).filter(id => id !== action.sessionId);
      const beforeIndex =
        action.beforeSessionId === null ? -1 : order.indexOf(action.beforeSessionId);
      order.splice(beforeIndex === -1 ? order.length : beforeIndex, 0, action.sessionId);
      return {
        ...state,
        sessionOrderByWorktree: { ...state.sessionOrderByWorktree, [action.worktreeId]: order },
      };
    }
    case 'replace': {
      if (action.oldSessionId === action.newSessionId) {
        return reduceWorktreeChatTabs(state, { type: 'open', sessionId: action.newSessionId });
      }

      const closedSessionIds = state.closedSessionIds.filter(
        sessionId => sessionId !== action.newSessionId
      );
      if (!closedSessionIds.includes(action.oldSessionId))
        closedSessionIds.push(action.oldSessionId);

      const sessionOrder = action.openSessionIds.includes(action.oldSessionId)
        ? action.openSessionIds.flatMap(sessionId =>
            sessionId === action.oldSessionId
              ? [action.newSessionId]
              : sessionId === action.newSessionId
                ? []
                : [sessionId]
          )
        : [...new Set([...action.openSessionIds, action.newSessionId])];
      const previousOrder = state.sessionOrderByWorktree[action.worktreeId] ?? [];
      if (
        closedSessionIds.length === state.closedSessionIds.length &&
        closedSessionIds.every((sessionId, index) => sessionId === state.closedSessionIds[index]) &&
        sessionOrder.length === previousOrder.length &&
        sessionOrder.every((sessionId, index) => sessionId === previousOrder[index])
      ) {
        return state;
      }

      return {
        closedSessionIds,
        sessionOrderByWorktree: {
          ...state.sessionOrderByWorktree,
          [action.worktreeId]: sessionOrder,
        },
      };
    }
  }
}

type WorkspaceChatTab = {
  sessionId: string;
  createdAt: string;
  lastActivityAt: string | null;
};

export type WorkspaceChatTabSummary = {
  worktreeId: string;
  openChats?: readonly WorkspaceChatTab[];
  closedChats?: readonly WorkspaceChatTab[];
  latestOpenSessionId: string | null;
};

export function workspaceChatTabsState(
  workspaces: readonly WorkspaceChatTabSummary[]
): WorktreeChatTabsState {
  return {
    closedSessionIds: workspaces.flatMap(workspace =>
      (workspace.closedChats ?? []).toReversed().map(chat => chat.sessionId)
    ),
    sessionOrderByWorktree: Object.fromEntries(
      workspaces.map(workspace => [
        workspace.worktreeId,
        (workspace.openChats ?? []).map(chat => chat.sessionId),
      ])
    ),
  };
}

export function patchWorkspaceChatTabs<Workspace extends WorkspaceChatTabSummary>(
  workspace: Workspace,
  action: WorktreeChatTabsAction
): Workspace {
  const before = workspaceChatTabsState([workspace]);
  const tabs = reduceWorktreeChatTabs(before, action);
  if (tabs === before) return workspace;
  const chats = [...(workspace.openChats ?? []), ...(workspace.closedChats ?? [])];
  const byId = new Map(chats.map(chat => [chat.sessionId, chat]));
  const orderedIds = getOpenWorktreeChatSessionIds(
    chats.map(chat => chat.sessionId),
    tabs.closedSessionIds,
    tabs.sessionOrderByWorktree[workspace.worktreeId]
  );
  const openChats = orderedIds.flatMap(id => {
    const chat = byId.get(id);
    return chat ? [chat] : [];
  });
  const closedChats = tabs.closedSessionIds.toReversed().flatMap(id => {
    const chat = byId.get(id);
    return chat ? [chat] : [];
  });
  const latestOpen = [...openChats].sort(
    (a, b) =>
      Date.parse(b.lastActivityAt ?? b.createdAt) - Date.parse(a.lastActivityAt ?? a.createdAt) ||
      b.sessionId.localeCompare(a.sessionId)
  )[0];
  return {
    ...workspace,
    openChats,
    closedChats,
    latestOpenSessionId: latestOpen?.sessionId ?? null,
  };
}

export function getOpenWorktreeChatSessionIds(
  sessionIds: readonly string[],
  closedSessionIds: readonly string[],
  sessionOrder: readonly string[] = []
): string[] {
  const knownIds = new Set(sessionIds);
  const closedIds = new Set(closedSessionIds);
  return [...new Set([...sessionOrder, ...sessionIds])].filter(
    sessionId => knownIds.has(sessionId) && !closedIds.has(sessionId)
  );
}

export function getClosedWorktreeChatSessionIds(
  sessionIds: readonly string[],
  closedSessionIds: readonly string[]
): string[] {
  const knownIds = new Set(sessionIds);
  return closedSessionIds.toReversed().filter(sessionId => knownIds.has(sessionId));
}

export function getLatestOpenChatSessionId(
  sessionIdsByRecency: readonly string[],
  closedSessionIds: readonly string[]
): string | null {
  const closedIds = new Set(closedSessionIds);
  return sessionIdsByRecency.find(sessionId => !closedIds.has(sessionId)) ?? null;
}

/**
 * A reloaded, history-restored, or discarded-then-revived document shows the
 * address it had, not one the user just asked to open, so its chat must not be
 * reopened.
 */
export function isRestoredDocumentNavigation(
  navigation: { name: string; type: string } | undefined,
  currentUrl: string,
  wasDiscarded: boolean
): boolean {
  if (!navigation || navigation.name !== currentUrl) return false;
  return wasDiscarded || navigation.type === 'reload' || navigation.type === 'back_forward';
}

/**
 * Chat addresses this window asked for that the router has not shown yet. The
 * router applies them in a transition, so the shown chat lags the request.
 * Null `target` is the worktree view.
 */
export type PendingChatNavigation = {
  target: string | null;
  requested: readonly (string | null)[];
} | null;

export function requestChatNavigation(
  pending: PendingChatNavigation,
  target: string | null
): PendingChatNavigation {
  return { target, requested: [...(pending?.requested ?? []), target] };
}

/**
 * Settles the pending navigation once the window shows `sessionId`. A chat this
 * window requested had its tab opened by that request, so arriving at it must
 * not reopen a tab the user closed in the meantime.
 */
export function arriveAtChatAddress(
  pending: PendingChatNavigation,
  sessionId: string | null
): { pending: PendingChatNavigation; requestedHere: boolean } {
  const requestedHere = pending?.requested.includes(sessionId) ?? false;
  return {
    pending: pending && requestedHere && pending.target !== sessionId ? pending : null,
    requestedHere,
  };
}

/** The chat the window is showing or about to show. */
export function getActiveChatSessionId(
  pending: PendingChatNavigation,
  currentSessionId: string | null
): string | null {
  return pending ? pending.target : currentSessionId;
}

export function getNextOpenChatSessionId(
  openSessionIds: readonly string[],
  closingSessionId: string
): string | null {
  const closingIndex = openSessionIds.indexOf(closingSessionId);
  if (closingIndex === -1) return null;

  return (
    openSessionIds[closingIndex - 1] ??
    openSessionIds.find(sessionId => sessionId !== closingSessionId) ??
    null
  );
}
