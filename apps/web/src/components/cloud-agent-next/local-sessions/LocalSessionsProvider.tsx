'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { v4 as uuidv4 } from 'uuid';
import { useRetireSecretDrafts } from '@/components/auth/useRetireSecretDrafts';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import { formatSessionError, parseCustomerBillingFailure } from '@kilocode/cloud-agent-sdk';
import { generateMessageId } from '@kilocode/cloud-agent-sdk/message-id';
import { generateKiloSessionId } from '@kilocode/session-ingest-contracts';
import {
  isAmbiguousCloudSessionCreationError,
  isCloudSessionCreationInProgressError,
} from '../types';
import {
  localSessionFailureReason,
  reconcileLocalSessions,
  renewLocalSessionInitialMessage,
  type LocalComposerSettings,
  type LocalSession,
  type LocalSessionAttempt,
  type LocalSessionSync,
} from './local-session';
import { readStoredLocalSessions, writeStoredLocalSessions } from './local-session-storage';

/** Sends one attempt of a session's request; resolves with the id the server used. */
export type SendLocalSession = (
  session: LocalSession,
  attempt: LocalSessionAttempt
) => Promise<string>;

export type LocalSessionDraft = Omit<
  LocalSession,
  'kiloSessionId' | 'operationKey' | 'createdAt' | 'sync'
>;

/** Waits before asking again while an earlier attempt still runs on the server. */
const IN_PROGRESS_RETRY_DELAYS_MS = [1000, 2000, 4000];

type LocalSessionsValue = {
  localSessions: readonly LocalSession[];
  /** False until stored sessions of this tab are back; a page connects only after. */
  restored: boolean;
  /** Adds the session under a new client id and sends its request. Returns null once retired. */
  createLocalSession: (draft: LocalSessionDraft) => string | null;
  setLocalComposer: (kiloSessionId: string, composer: LocalComposerSettings | null) => void;
  /**
   * Retries a failed session and returns the id it continues under. A failure with
   * a known outcome may still own the old id, so that retry moves to a new id.
   */
  retryLocalSession: (kiloSessionId: string) => string | null;
  /** Drops the session; a discarded first prompt goes back to the new-session form. */
  discardLocalSession: (kiloSessionId: string) => void;
  /** The first prompt of the last discarded new session, for the new-session form. */
  discardedPrompt: string | null;
  clearDiscardedPrompt: () => void;
  /** Drops synced sessions that the server lists now. */
  settleLocalSessions: (listedIds: ReadonlySet<string>, openSessionId: string | null) => void;
};

const LocalSessionsContext = createContext<LocalSessionsValue>({
  localSessions: [],
  restored: true,
  createLocalSession: () => {
    throw new Error('LocalSessionsProvider is missing');
  },
  retryLocalSession: () => null,
  setLocalComposer: () => {},
  discardLocalSession: () => {},
  discardedPrompt: null,
  clearDiscardedPrompt: () => {},
  settleLocalSessions: () => {},
});

function attemptOf(session: LocalSessionAttempt): LocalSessionAttempt {
  return { kiloSessionId: session.kiloSessionId, operationKey: session.operationKey };
}

function newAttempt(): LocalSessionAttempt {
  return { kiloSessionId: generateKiloSessionId(), operationKey: uuidv4() };
}

function failedSync(error: unknown, canReleaseUploads: boolean): LocalSessionSync {
  const retrySameAttempt = isAmbiguousCloudSessionCreationError(error);
  const reason = localSessionFailureReason(error);
  return {
    state: 'failed',
    message: formatSessionError(error),
    ...(reason === undefined ? {} : { reason }),
    retrySameAttempt,
    canReleaseUploads: canReleaseUploads && !retrySameAttempt,
    billingFailure: parseCustomerBillingFailure(error),
  };
}

export function LocalSessionsProvider({
  storageKey,
  currentUserId,
  send,
  onAdopted,
  onDiscard,
  children,
}: {
  storageKey: string;
  /** The server-rendered account this storage key belongs to. */
  currentUserId: string;
  send: SendLocalSession;
  /** The server created a session under its own id (an older server). */
  onAdopted: (localId: string, serverId: string) => void;
  onDiscard: (session: LocalSession) => void;
  children: ReactNode;
}) {
  const [localSessions, setLocalSessions] = useState<readonly LocalSession[]>([]);
  const [restored, setRestored] = useState(false);
  const [discardedPrompt, setDiscardedPrompt] = useState<string | null>(null);
  const localSessionsRef = useRef(localSessions);
  const updateLocalSessions = useCallback(
    (update: (sessions: readonly LocalSession[]) => readonly LocalSession[]) => {
      const next = update(localSessionsRef.current);
      localSessionsRef.current = next;
      setLocalSessions(next);
    },
    []
  );
  const mountedRef = useRef(true);
  const retiredRef = useRef(false);
  const initialViewerIdentityCheckedRef = useRef(false);
  // While the viewer identity is unknown, stored sessions stay in storage unseen.
  const preserveStoredSessionsRef = useRef(false);
  const unseenStoredSessionsRef = useRef<readonly LocalSession[]>([]);
  const viewer = useBrowserViewer();
  const pendingRetriesRef = useRef(new Set<() => void>());
  // Resolves false when cleanup cancels the wait, so the caller stops retrying.
  const waitForRetry = useCallback(
    (ms: number) =>
      new Promise<boolean>(resolve => {
        let cancel = () => {};
        const timer = setTimeout(() => {
          pendingRetriesRef.current.delete(cancel);
          resolve(true);
        }, ms);
        cancel = () => {
          clearTimeout(timer);
          pendingRetriesRef.current.delete(cancel);
          resolve(false);
        };
        pendingRetriesRef.current.add(cancel);
      }),
    []
  );
  const sendRef = useRef(send);
  sendRef.current = send;
  const onAdoptedRef = useRef(onAdopted);
  onAdoptedRef.current = onAdopted;
  const onDiscardRef = useRef(onDiscard);
  onDiscardRef.current = onDiscard;

  const run = useCallback(
    async (session: LocalSession, attempt: LocalSessionAttempt, canReleaseUploads = false) => {
      const isCurrent = (item: LocalSession) =>
        item.kiloSessionId === attempt.kiloSessionId && item.operationKey === attempt.operationKey;
      const settle = (next: LocalSessionSync) =>
        updateLocalSessions(previous =>
          previous.map(item => (isCurrent(item) ? { ...item, sync: next } : item))
        );
      for (let tries = 0; ; tries++) {
        try {
          const serverId = await sendRef.current(session, attempt);
          if (!mountedRef.current || retiredRef.current) return;
          if (serverId === attempt.kiloSessionId) {
            settle({ state: 'synced' });
          } else {
            updateLocalSessions(previous => previous.filter(item => !isCurrent(item)));
            onAdoptedRef.current(attempt.kiloSessionId, serverId);
          }
          return;
        } catch (error) {
          if (!mountedRef.current || retiredRef.current) return;
          const delay = IN_PROGRESS_RETRY_DELAYS_MS[tries];
          if (delay === undefined || !isCloudSessionCreationInProgressError(error)) {
            settle(failedSync(error, canReleaseUploads));
            return;
          }
          canReleaseUploads = false;
          if (!(await waitForRetry(delay))) return;
          if (
            !mountedRef.current ||
            retiredRef.current ||
            !localSessionsRef.current.some(isCurrent)
          ) {
            return;
          }
        }
      }
    },
    [updateLocalSessions, waitForRetry]
  );

  const retireLocalSessions = useCallback(() => {
    retiredRef.current = true;
    preserveStoredSessionsRef.current = false;
    unseenStoredSessionsRef.current = [];
    for (const cancel of [...pendingRetriesRef.current]) cancel();
    pendingRetriesRef.current.clear();
    updateLocalSessions(() => []);
    setDiscardedPrompt(null);
    writeStoredLocalSessions(storageKey, []);
  }, [storageKey, updateLocalSessions]);

  // Runs before the page's next layout effects, so a reloaded page sees its local
  // session before it decides whether to connect. Stored sessions belong to the
  // server-rendered account, so they are only restored once the viewer resolves to it.
  useLayoutEffect(() => {
    if (initialViewerIdentityCheckedRef.current) return;
    if (viewer.status === 'loading') return;
    if (
      viewer.status === 'authenticated' &&
      viewer.kiloUserId === undefined &&
      !viewer.identityUnavailable
    ) {
      return;
    }
    if (
      viewer.status === 'unauthenticated' ||
      (viewer.kiloUserId !== undefined && viewer.kiloUserId !== currentUserId)
    ) {
      initialViewerIdentityCheckedRef.current = true;
      retireLocalSessions();
      setRestored(true);
      return;
    }
    if (viewer.kiloUserId === undefined) {
      // The viewer settled without naming its account, so stored drafts stay off this
      // page without being discarded. The page still works for new sessions, and a
      // later resolution checks the identity again.
      if (!restored) {
        preserveStoredSessionsRef.current = true;
        const visibleIds = new Set(localSessionsRef.current.map(session => session.kiloSessionId));
        unseenStoredSessionsRef.current = readStoredLocalSessions(storageKey).filter(
          session => !visibleIds.has(session.kiloSessionId)
        );
        setRestored(true);
      }
      return;
    }
    initialViewerIdentityCheckedRef.current = true;
    preserveStoredSessionsRef.current = false;
    unseenStoredSessionsRef.current = [];
    const stored = readStoredLocalSessions(storageKey).filter(
      session => session.sync.state !== 'synced'
    );
    const existingIds = new Set(localSessionsRef.current.map(session => session.kiloSessionId));
    updateLocalSessions(previous => {
      const previousById = new Map(
        previous.map(session => [session.kiloSessionId, session] as const)
      );
      const restoredSessions = stored.map(
        session => previousById.get(session.kiloSessionId) ?? session
      );
      const storedIds = new Set(stored.map(session => session.kiloSessionId));
      const created = previous.filter(session => !storedIds.has(session.kiloSessionId));
      return created.length === 0 ? restoredSessions : [...restoredSessions, ...created];
    });
    setRestored(true);
    for (const session of stored) {
      if (session.sync.state === 'syncing' && !existingIds.has(session.kiloSessionId)) {
        void run(session, attemptOf(session));
      }
    }
  }, [
    currentUserId,
    retireLocalSessions,
    restored,
    run,
    storageKey,
    updateLocalSessions,
    viewer.identityUnavailable,
    viewer.kiloUserId,
    viewer.status,
  ]);

  useEffect(() => {
    if (!restored) return;
    if (preserveStoredSessionsRef.current) {
      writeStoredLocalSessions(storageKey, [...unseenStoredSessionsRef.current, ...localSessions]);
      return;
    }
    writeStoredLocalSessions(storageKey, localSessions);
  }, [localSessions, restored, storageKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const cancel of [...pendingRetriesRef.current]) cancel();
      pendingRetriesRef.current.clear();
    };
  }, []);

  const createLocalSession = useCallback(
    (draft: LocalSessionDraft) => {
      if (!restored || retiredRef.current) return null;
      const attempt = newAttempt();
      const session: LocalSession = {
        ...draft,
        ...attempt,
        createdAt: new Date().toISOString(),
        sync: { state: 'syncing' },
      };
      updateLocalSessions(previous => [...previous, session]);
      void run(session, attempt, true);
      return attempt.kiloSessionId;
    },
    [restored, run, updateLocalSessions]
  );

  const retryLocalSession = useCallback(
    (kiloSessionId: string) => {
      if (!restored || retiredRef.current) return null;
      const session = localSessionsRef.current.find(item => item.kiloSessionId === kiloSessionId);
      if (!session || session.sync.state !== 'failed') return null;

      const retrySameAttempt = session.sync.retrySameAttempt;
      const attempt = retrySameAttempt
        ? { kiloSessionId, operationKey: session.operationKey }
        : newAttempt();
      const base = retrySameAttempt
        ? session
        : renewLocalSessionInitialMessage(session, generateMessageId());
      const retried: LocalSession = { ...base, ...attempt, sync: { state: 'syncing' } };
      updateLocalSessions(previous =>
        previous.map(item => (item.kiloSessionId === kiloSessionId ? retried : item))
      );
      void run(retried, attempt, session.sync.canReleaseUploads === true);
      return attempt.kiloSessionId;
    },
    [restored, run, updateLocalSessions]
  );

  const setLocalComposer = useCallback(
    (kiloSessionId: string, composer: LocalComposerSettings | null) => {
      const update = (sessions: readonly LocalSession[]) =>
        sessions.map(session =>
          session.kiloSessionId === kiloSessionId ? { ...session, composer } : session
        );
      updateLocalSessions(update);
    },
    [updateLocalSessions]
  );

  const discardLocalSession = useCallback(
    (kiloSessionId: string) => {
      if (retiredRef.current) return;
      const session = localSessionsRef.current.find(item => item.kiloSessionId === kiloSessionId);
      if (!session) return;
      updateLocalSessions(previous =>
        previous.filter(item => item.kiloSessionId !== kiloSessionId)
      );
      if (session.firstMessage) setDiscardedPrompt(session.firstMessage.prompt);
      // An earlier ambiguous or restored attempt may still be linking uploads.
      if (session.sync.state === 'failed' && session.sync.canReleaseUploads === true) {
        onDiscardRef.current(session);
      }
    },
    [updateLocalSessions]
  );

  const clearDiscardedPrompt = useCallback(() => setDiscardedPrompt(null), []);
  useRetireSecretDrafts(retireLocalSessions, { skipInitial: true });

  const settleLocalSessions = useCallback(
    (listedIds: ReadonlySet<string>, openSessionId: string | null) => {
      updateLocalSessions(previous => reconcileLocalSessions(previous, listedIds, openSessionId));
    },
    [updateLocalSessions]
  );

  const value = useMemo(
    () => ({
      localSessions,
      restored,
      createLocalSession,
      setLocalComposer,
      retryLocalSession,
      discardLocalSession,
      discardedPrompt,
      clearDiscardedPrompt,
      settleLocalSessions,
    }),
    [
      localSessions,
      restored,
      createLocalSession,
      setLocalComposer,
      retryLocalSession,
      discardLocalSession,
      discardedPrompt,
      clearDiscardedPrompt,
      settleLocalSessions,
    ]
  );
  return <LocalSessionsContext.Provider value={value}>{children}</LocalSessionsContext.Provider>;
}

export function useLocalSessions(): LocalSessionsValue {
  return useContext(LocalSessionsContext);
}

export function useLocalSession(kiloSessionId: string | null): LocalSession | null {
  const { localSessions } = useLocalSessions();
  return localSessions.find(session => session.kiloSessionId === kiloSessionId) ?? null;
}
