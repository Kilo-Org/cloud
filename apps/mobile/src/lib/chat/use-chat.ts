import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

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
  snapshotOf,
  watch,
  watchChats,
} from './state';
import { forgetQuestions, titledByAsked } from './pending';
import { type ChatSummary, deleteChat, listChats, renameChat, summaryOfChat } from './store';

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

const listKey = (scope: string) => ['chats', scope] as const;
const summaryKey = (scope: string, sessionId: string) =>
  ['chat-summary', scope, sessionId] as const;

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
};

export function useChatList(place: ChatPlace | null): ChatList {
  const scope = place?.chatScope ?? null;
  const client = useQueryClient();
  const query = useQuery({
    queryKey: listKey(scope ?? ''),
    enabled: place !== null,
    // The list is read from the device's database, so no connection is needed.
    networkMode: 'always',
    queryFn: async () => {
      if (place === null) {
        return [];
      }
      await prepareChats(place);
      return titledByAsked(listChats(await encryptedDatabase(), place.chatScope));
    },
  });
  // A chat writes its turns when its answer ends, and the title of a row is the
  // first thing said in it. The list is read again whenever a chat starts or
  // stops working, whichever screen that happened on.
  useEffect(
    () =>
      watchChats(() => {
        void client.invalidateQueries({ queryKey: listKey(scope ?? '') });
      }),
    [client, scope]
  );

  const remove = useCallback(
    async (sessionId: string) => {
      const db = await encryptedDatabase();
      const current = snapshotOf(sessionId).sessionId;
      await releaseChat(current);
      await forgetQuestions(current);
      deleteChat(db, current);
      await client.invalidateQueries({ queryKey: listKey(scope ?? '') });
    },
    [client, scope]
  );
  const rename = useCallback(
    async (sessionId: string, title: string) => {
      const db = await encryptedDatabase();
      const current = snapshotOf(sessionId).sessionId;
      renameChat(db, current, title);
      await Promise.all([
        client.invalidateQueries({ queryKey: listKey(scope ?? '') }),
        client.invalidateQueries({ queryKey: summaryKey(scope ?? '', current) }),
      ]);
    },
    [client, scope]
  );
  return {
    chats: query.data ?? [],
    isLoading: query.isLoading,
    isError: query.isError,
    isSuccess: query.isSuccess,
    refetch: () => {
      void query.refetch();
    },
    remove,
    rename,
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
  const query = useQuery({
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
      watchChats(() => {
        void client.invalidateQueries({ queryKey: summaryKey(scope ?? '', sessionId) });
      }),
    [client, scope, sessionId]
  );

  const rename = useCallback(
    async (targetSessionId: string, title: string) => {
      const db = await encryptedDatabase();
      const current = snapshotOf(targetSessionId).sessionId;
      renameChat(db, current, title);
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
    useCallback(listener => watch(opened, listener), [opened]),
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
    useCallback(listener => watch(sessionId, listener), [sessionId]),
    useCallback(() => snapshotOf(sessionId).status, [sessionId])
  );
}

/** Starts a chat and answers with the session to open. */
export { startChat as newChat };
