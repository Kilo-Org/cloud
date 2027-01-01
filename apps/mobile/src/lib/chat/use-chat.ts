/* eslint-disable max-lines -- the list paging state, single-session summary, and chat surface hooks stay beside their shared query keys */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { type LocalImage } from '@/lib/agent-attachments/local-image';
import { getAuthenticatedOwner, subscribeAuthenticatedOwner } from '@/lib/context-scope';
import { useRestoredAccountId } from '@/lib/hooks/use-restored-account-id';
import { useOrganization } from '@/lib/organization-context';
import { encryptedDatabase } from '@/lib/persist/encrypted-kv';
import { type ChatPlace, chatPlaceOf } from './scope';
import {
  enterChat,
  prepareChats,
  releaseChat,
  retryChat,
  say,
  startChat,
  stopChat,
} from './registry';
import {
  change,
  type ChatSelection,
  type ChatState,
  type ChatTarget,
  type Displaced,
  notifyChatsChanged,
  snapshotOf,
  watchAnswer,
  watchChats,
  watchSettled,
} from './state';
import { forgetQuestions, titledByAsked } from './pending';
import {
  type ChatPageCursor,
  type ChatPageItem,
  type ChatSummary,
  chatSummaryOf,
  deleteChat,
  listChatsPage,
  mergeAppendedPageRows,
  mergeFirstPageRows,
  reconcileChatRows,
  renameChat,
  summaryOfChat,
} from './store';

/**
 * The chat surface, as React sees it.
 *
 * The list is a query, because it is read from the database and refetched when
 * something changes it. One conversation is not: it is running in the registry
 * whether or not a screen is mounted, so a screen subscribes to it and draws
 * whatever it says.
 */

/**
 * Where the signed-in account's chats live.
 *
 * A chat is on the device, so it must open when the account cannot be
 * confirmed: offline, or with the API down. The restored account answers then,
 * the same one the app shell opened on.
 */
export function useChatPlace(): ChatPlace | null {
  const { organizationId } = useOrganization();
  const owner = useSyncExternalStore(subscribeAuthenticatedOwner, getAuthenticatedOwner);
  const userId = useRestoredAccountId(owner.authEpoch, owner.restored);
  return chatPlaceOf(userId, organizationId);
}

export const CHATS_QUERY_PREFIX = ['chats'] as const;
export const CHAT_SUMMARY_QUERY_PREFIX = ['chat-summary'] as const;

const listKey = (scope: string) => [...CHATS_QUERY_PREFIX, scope] as const;
const summaryKey = (scope: string, sessionId: string) =>
  [...CHAT_SUMMARY_QUERY_PREFIX, scope, sessionId] as const;

type FirstPage = {
  readonly chats: readonly ChatPageItem[];
  readonly nextCursor: ChatPageCursor | null;
};

const EMPTY_FIRST_PAGE: FirstPage = { chats: [], nextCursor: null };

type LoadedList = {
  readonly scope: string | null;
  readonly rows: readonly ChatPageItem[];
  readonly hasMore: boolean;
  readonly appliedFirst: FirstPage | undefined;
  readonly loadingMore: boolean;
  readonly loadMoreError: boolean;
};

const EMPTY_LOADED: LoadedList = {
  scope: null,
  rows: [],
  hasMore: false,
  appliedFirst: undefined,
  loadingMore: false,
  loadMoreError: false,
};

function applyFirstPage(previous: LoadedList, scope: string | null, first: FirstPage): LoadedList {
  const sameScope = previous.scope === scope;
  const base = sameScope ? previous : { ...EMPTY_LOADED, scope };
  const merged = mergeFirstPageRows(base.rows, base.hasMore, {
    chats: first.chats,
    hasMore: first.nextCursor !== null,
  });
  return {
    ...base,
    scope,
    rows: merged.rows,
    hasMore: merged.hasMore,
    appliedFirst: first,
    loadingMore: base.loadingMore,
    loadMoreError: base.loadMoreError,
  };
}

/** The chat list, as a screen reads it. */
export type ChatList = {
  readonly chats: readonly ChatSummary[];
  readonly isLoading: boolean;
  readonly isError: boolean;
  /**
   * The read answered with a list. Only an answered list can say there are no
   * chats; a pending, paused or failed read says nothing about the rows.
   */
  readonly isSuccess: boolean;
  readonly refetch: () => void;
  readonly remove: (sessionId: string) => Promise<void>;
  readonly rename: (sessionId: string, title: string) => Promise<void>;
  /** Whether an older page can still be read below the loaded rows. */
  readonly hasMore?: boolean;
  readonly isLoadingMore?: boolean;
  /** A failed next-page read, which is retried without dropping loaded rows. */
  readonly loadMoreError?: boolean;
  readonly loadMore?: () => void;
  readonly retryLoadMore?: () => void;
};

export function useChatList(place: ChatPlace | null): ChatList {
  const scope = place?.chatScope ?? null;
  const client = useQueryClient();
  const query = useQuery<FirstPage>({
    queryKey: listKey(scope ?? ''),
    enabled: place !== null,
    // The list is read from the device's database, so no connection is needed.
    networkMode: 'always',
    queryFn: async () => {
      if (place === null) {
        return EMPTY_FIRST_PAGE;
      }
      await prepareChats(place);
      const page = listChatsPage(await encryptedDatabase(), place.chatScope);
      return { chats: await titledByAsked(page.chats), nextCursor: page.nextCursor };
    },
  });
  const [loaded, setLoaded] = useState<LoadedList>(EMPTY_LOADED);
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const epochRef = useRef(0);
  const revisionRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const firstData = query.data;

  useEffect(() => {
    epochRef.current += 1;
    revisionRef.current += 1;
    loadingMoreRef.current = false;
    return () => {
      epochRef.current += 1;
      revisionRef.current += 1;
      loadingMoreRef.current = false;
    };
  }, [scope]);

  useEffect(() => {
    if (firstData === undefined) {
      return;
    }
    revisionRef.current += 1;
    setLoaded(previous => applyFirstPage(previous, scope, firstData));
  }, [firstData, scope]);

  const visible = useMemo(() => {
    const sameScope = loaded.scope === scope;
    const rows = sameScope ? loaded.rows : [];
    const hasMore = sameScope ? loaded.hasMore : false;
    const appliedFirst = sameScope ? loaded.appliedFirst : undefined;
    if (firstData === undefined || appliedFirst === firstData) {
      return { rows, hasMore };
    }
    return mergeFirstPageRows(rows, hasMore, {
      chats: firstData.chats,
      hasMore: firstData.nextCursor !== null,
    });
  }, [firstData, loaded, scope]);

  const refreshAffected = useCallback(
    async (sessionIds: readonly string[]) => {
      if (place === null || scope === null || sessionIds.length === 0) {
        return;
      }
      const requestScope = scope;
      const epoch = epochRef.current;
      try {
        await prepareChats(place);
        const db = await encryptedDatabase();
        const updates = new Map<string, ChatPageItem | null>();
        const summaries: ChatPageItem[] = [];
        for (const sessionId of sessionIds) {
          const summary = chatSummaryOf(db, requestScope, sessionId);
          if (summary === null) {
            updates.set(sessionId, null);
          } else {
            summaries.push(summary);
          }
        }
        const titled = await titledByAsked(summaries);
        for (const summary of titled) {
          updates.set(summary.sessionId, summary);
        }
        if (scopeRef.current !== requestScope || epochRef.current !== epoch) {
          return;
        }
        revisionRef.current += 1;
        setLoaded(previous => {
          if (previous.scope !== requestScope) {
            return previous;
          }
          const reconciled = reconcileChatRows(previous.rows, updates);
          return reconciled.changed ? { ...previous, rows: reconciled.rows } : previous;
        });
      } catch {
        // A refresh that cannot read leaves the loaded rows in place for the
        // next notification or page read to repair.
      }
    },
    [place, scope]
  );

  // A chat writes its turns when its answer ends, and the title of a row is the
  // first thing said in it. The first page is refreshed whenever a chat starts
  // or stops working, and only the affected summaries are reconciled, so loaded
  // pages and the list's scroll position are not discarded.
  useEffect(
    () =>
      watchChats(changed => {
        if (scope === null) {
          return;
        }
        void client.invalidateQueries({ queryKey: listKey(scope) });
        if (changed.length > 0) {
          void refreshAffected(changed);
        }
      }),
    [client, refreshAffected, scope]
  );

  const loadMore = useCallback(() => {
    if (place === null || scope === null) {
      return;
    }
    const current = loadedRef.current;
    if (
      current.scope !== scope ||
      !current.hasMore ||
      current.loadingMore ||
      loadingMoreRef.current
    ) {
      return;
    }
    const cursor = current.rows.at(-1)?.cursor;
    if (cursor === undefined) {
      return;
    }
    const requestScope = scope;
    const epoch = epochRef.current;
    const revision = revisionRef.current;
    loadingMoreRef.current = true;
    setLoaded(previous =>
      previous.scope === requestScope
        ? { ...previous, loadingMore: true, loadMoreError: false }
        : previous
    );
    void (async () => {
      try {
        await prepareChats(place);
        const page = listChatsPage(await encryptedDatabase(), requestScope, { cursor });
        const titled = await titledByAsked(page.chats);
        if (
          scopeRef.current !== requestScope ||
          epochRef.current !== epoch ||
          revisionRef.current !== revision
        ) {
          return;
        }
        setLoaded(previous => {
          if (previous.scope !== requestScope) {
            return previous;
          }
          if (revisionRef.current !== revision) {
            return previous.loadingMore ? { ...previous, loadingMore: false } : previous;
          }
          return {
            ...previous,
            rows: mergeAppendedPageRows(previous.rows, titled),
            hasMore: page.nextCursor !== null,
            loadingMore: false,
            loadMoreError: false,
          };
        });
      } catch {
        if (
          scopeRef.current !== requestScope ||
          epochRef.current !== epoch ||
          revisionRef.current !== revision
        ) {
          return;
        }
        setLoaded(previous =>
          previous.scope === requestScope
            ? { ...previous, loadingMore: false, loadMoreError: true }
            : previous
        );
      } finally {
        if (epochRef.current === epoch) {
          loadingMoreRef.current = false;
          setLoaded(previous =>
            previous.scope === requestScope && previous.loadingMore
              ? { ...previous, loadingMore: false }
              : previous
          );
        }
      }
    })();
  }, [place, scope]);

  const remove = useCallback(
    async (sessionId: string) => {
      const db = await encryptedDatabase();
      const current = snapshotOf(sessionId).sessionId;
      await releaseChat(current);
      await forgetQuestions(current);
      await deleteChat(db, current);
      revisionRef.current += 1;
      setLoaded(previous => {
        if (previous.scope !== scope) {
          return previous;
        }
        const updates = new Map<string, ChatPageItem | null>([
          [sessionId, null],
          [current, null],
        ]);
        const reconciled = reconcileChatRows(previous.rows, updates);
        return reconciled.changed ? { ...previous, rows: reconciled.rows } : previous;
      });
      notifyChatsChanged([current]);
      await client.invalidateQueries({ queryKey: listKey(scope ?? '') });
    },
    [client, scope]
  );

  const rename = useCallback(
    async (sessionId: string, title: string) => {
      const db = await encryptedDatabase();
      const current = snapshotOf(sessionId).sessionId;
      renameChat(db, current, title);
      revisionRef.current += 1;
      setLoaded(previous => {
        if (previous.scope !== scope) {
          return previous;
        }
        const rows = previous.rows.map(row => {
          if (row.sessionId !== sessionId && row.sessionId !== current) {
            return row;
          }
          return { ...row, title };
        });
        const changed = rows.some((row, index) => row !== previous.rows[index]);
        return changed ? { ...previous, rows } : previous;
      });
      notifyChatsChanged([sessionId, current]);
      await Promise.all([
        client.invalidateQueries({ queryKey: listKey(scope ?? '') }),
        client.invalidateQueries({ queryKey: summaryKey(scope ?? '', current) }),
      ]);
    },
    [client, scope]
  );

  return {
    chats: visible.rows,
    isLoading: query.isLoading,
    isError: query.isError,
    isSuccess: query.isSuccess,
    refetch: () => {
      void query.refetch();
    },
    remove,
    rename,
    hasMore: visible.hasMore,
    isLoadingMore: loaded.scope === scope ? loaded.loadingMore : false,
    loadMoreError: loaded.scope === scope ? loaded.loadMoreError : false,
    loadMore,
    retryLoadMore: loadMore,
  };
}

/** One chat's row, as the chat screen reads it. */
export type ChatSummaryState = {
  readonly summary: ChatSummary | null;
  readonly rename: (sessionId: string, title: string) => Promise<void>;
};

/**
 * One chat's summary, keyed by scope and session id.
 *
 * A chat screen needs only the row of the chat it is showing. Reading it
 * through the session lookup keeps a turn transition from rereading every chat
 * in the scope and rebuilding a map of them. The pending first question still
 * stands in for the title when the stored row has no name yet.
 */
export function useChatSummary(place: ChatPlace | null, sessionId: string): ChatSummaryState {
  const scope = place?.chatScope ?? null;
  const client = useQueryClient();
  const query = useQuery<ChatSummary | null>({
    queryKey: summaryKey(scope ?? '', sessionId),
    enabled: place !== null && sessionId !== '',
    // The summary is read from the device's database, so no connection is needed.
    networkMode: 'always',
    queryFn: async () => {
      if (place === null || sessionId === '') {
        return null;
      }
      await prepareChats(place);
      const summary = summaryOfChat(await encryptedDatabase(), place.chatScope, sessionId);
      if (summary === null) {
        return null;
      }
      const [titled] = await titledByAsked([summary]);
      return titled ?? null;
    },
  });
  // The chat's rows and derived title move with the same transitions that tell
  // the chat list: a new chat, a working/idle turn, a failed first question, a
  // model-switch session move, or a rename.
  useEffect(
    () =>
      watchChats(changed => {
        if (scope === null || sessionId === '') {
          return;
        }
        if (changed.length === 0 || changed.includes(sessionId)) {
          void client.invalidateQueries({ queryKey: summaryKey(scope, sessionId) });
        }
      }),
    [client, scope, sessionId]
  );

  const rename = useCallback(
    async (targetSessionId: string, title: string) => {
      const db = await encryptedDatabase();
      const current = snapshotOf(targetSessionId).sessionId;
      renameChat(db, current, title);
      const update = (keySessionId: string) => {
        client.setQueryData<ChatSummary | null>(summaryKey(scope ?? '', keySessionId), held => {
          if (held === undefined || held === null) {
            return held;
          }
          return { ...held, title };
        });
      };
      update(targetSessionId);
      update(current);
      notifyChatsChanged([targetSessionId, current]);
      await Promise.all([
        client.invalidateQueries({ queryKey: summaryKey(scope ?? '', current) }),
        client.invalidateQueries({ queryKey: listKey(scope ?? '') }),
      ]);
    },
    [client, scope]
  );
  return {
    summary: query.data ?? null,
    rename,
  };
}

/**
 * One conversation.
 *
 * `sessionId` is state rather than a prop straight from the route, because
 * switching models moves the conversation onto a new session and the screen
 * has to follow it.
 */
/** One conversation, as a screen reads it. */
export type OpenChat = {
  readonly state: ChatState;
  readonly send: (
    text: string,
    target: ChatTarget,
    images?: readonly LocalImage[]
  ) => Promise<void>;
  readonly stop: () => Promise<void>;
  /** Asks again the question in the slot, or one a later send kept in the transcript. */
  readonly retry: (displaced?: Displaced) => Promise<void>;
  /** Records the composer's resolved model and effort as its pending selection. */
  readonly selectTarget: (target: ChatSelection) => void;
};

export function useChat(place: ChatPlace | null, opened: string): OpenChat {
  const state = useSyncExternalStore(
    useCallback(listener => watchSettled(opened, listener), [opened]),
    useCallback(() => snapshotOf(opened), [opened])
  );

  // Switching models clones the conversation onto a new session, and the screen
  // has to follow it. It is not always this screen that asks: a question typed
  // on another model while an answer was arriving moves the chat when it is
  // finally asked. The state says where it went, and its session id is the one
  // chat actions use, so the screen never holds a second copy to fall behind.
  const sessionId = state.sessionId;

  useEffect(() => {
    if (place !== null) {
      void enterChat(place, sessionId);
    }
  }, [place, sessionId]);

  return {
    state,
    send: async (text, target, images = []) => {
      await say(sessionId, { text, images }, target);
    },
    stop: async () => {
      await stopChat(sessionId);
    },
    retry: async displaced => {
      // A chat whose open failed is not held: entering it again is the retry.
      // Entering an open chat does nothing, so the order is safe either way.
      if (place !== null) {
        await enterChat(place, sessionId);
      }
      await retryChat(sessionId, displaced);
    },
    selectTarget: target => {
      change(sessionId, { selection: target });
    },
  };
}

/**
 * Whether a chat is answering right now.
 *
 * A row in the list shows the same live mark a running session does, and the
 * answer it is waiting on may have been asked on another screen, so the row
 * reads the registry rather than the database.
 */
export function useChatStatus(sessionId: string): ChatState['status'] {
  return useSyncExternalStore(
    useCallback(listener => watchSettled(sessionId, listener), [sessionId]),
    useCallback(() => snapshotOf(sessionId).status, [sessionId])
  );
}

/**
 * The answer arriving right now, for a screen's live answer subtree. Streaming
 * deltas coalesce to at most one notification per animation frame; structural
 * and terminal changes notify immediately so tools, status and clearing stay
 * in step without re-rendering the settled screen.
 */
export function useChatAnswer(sessionId: string, subscribed = true): ChatState['answering'] {
  return useSyncExternalStore(
    useCallback(
      listener => (subscribed ? watchAnswer(sessionId, listener) : () => undefined),
      [sessionId, subscribed]
    ),
    useCallback(() => snapshotOf(sessionId).answering, [sessionId])
  );
}

/** Starts a chat and answers with the session to open. */
export { startChat as newChat };
