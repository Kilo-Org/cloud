'use client';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  skipToken,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryKey,
  type UseQueryOptions,
} from '@tanstack/react-query';
import { v4 as uuidv4 } from 'uuid';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';
import { isNewSession } from '@/lib/cloud-agent/session-type';
import type { StoredSession } from './types';
import type { SessionConfig } from '@kilocode/cloud-agent-sdk';
import type { WorktreeFileReviewBindings, WorktreeReviewEditor } from './worktree-review-bindings';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import { isControlPlaneSessionId } from '@kilocode/session-ingest-contracts';
import type { WorktreeReviewSendApi } from './worktree-review-send';
import type {
  GetWorktreeChangesOutput,
  WorktreeFileQuery,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import {
  getWorktreeReviewFreshness,
  sameWorktreeReviewCapture,
  serializeWorktreeReview,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from './worktree-review';
import {
  createWorktreeReviewSnapshotIndex,
  findWorktreeReviewSnapshotFile,
  isWorktreeReviewFileAbsent,
  isWorktreeReviewFileAbsentFromIndex,
  verifyWorktreeReviewComments,
  type WorktreeReviewVerification,
} from './worktree-review-verify';
import {
  createWorktreeReviewDraft,
  createWorktreeReviewStore,
  getWorktreeReviewSourceSessionIds,
  hasPendingWorktreeReview,
  worktreeReviewSavedReadOptions,
  worktreeReviewScopeKey,
  type WorktreeReviewScope,
} from './worktree-review-state';
import { createWorktreeReviewPersistence } from './worktree-review-persistence';
import { getWorktreeChangesQueryKey } from './worktree-changes';

export type WorktreeReviewDestination = {
  sessionId: string;
  cloudAgentSessionId: string;
  title: string;
};

const WORKTREE_REVIEW_UNVERIFIED_RETRY_DELAYS_MS = [1_000, 3_000];
const WORKTREE_REVIEW_SESSION_STALE_TIME_MS = 30_000;
const WORKTREE_REVIEW_SAVED_CAPTURE_STALE_TIME_MS = 5_000;
const WORKTREE_REVIEW_MAX_CONCURRENT_FILE_FETCHES = 6;

type ConcurrencyLimiter = <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

function createAbortError(): Error {
  const error = new Error('Concurrency-limited task was cancelled');
  error.name = 'AbortError';
  return error;
}

function createConcurrencyLimiter(limit: number): ConcurrencyLimiter {
  const normalizedLimit = Number.isNaN(limit) ? 1 : Math.max(1, Math.floor(limit));
  let active = 0;
  type Waiter = {
    start: () => void;
  };
  const waiting: Waiter[] = [];
  const grantNextSlot = () => {
    while (active < normalizedLimit && waiting.length > 0) {
      active += 1;
      waiting.shift()?.start();
    }
  };
  return async function runLimited<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw createAbortError();
    if (active >= normalizedLimit) {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          const index = waiting.indexOf(waiter);
          if (index >= 0) waiting.splice(index, 1);
          reject(createAbortError());
        };
        const waiter: Waiter = {
          start: () => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            resolve();
          },
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        waiting.push(waiter);
      });
      if (signal?.aborted) {
        active -= 1;
        grantNextSlot();
        throw createAbortError();
      }
    } else {
      active += 1;
    }
    try {
      if (signal?.aborted) throw createAbortError();
      return await task();
    } finally {
      active -= 1;
      grantNextSlot();
    }
  };
}

type WorktreeReviewVerificationRecord = {
  signature: string;
  phase: 'inflight' | 'settled';
};

function worktreeReviewVerificationSignature(
  comment: WorktreeReviewComment,
  capture: WorktreeReviewCapture
): string {
  return JSON.stringify([
    comment.id,
    comment.anchor.path,
    comment.anchor.capture,
    comment.anchor.range,
    comment.anchor.quote,
    capture.revision,
    capture.scope,
    capture.capturedAt,
    capture.comparison,
  ]);
}

function deleteAbsentIds<T>(entries: Map<string, T>, liveIds: ReadonlySet<string>) {
  for (const id of entries.keys()) {
    if (!liveIds.has(id)) entries.delete(id);
  }
}

function pruneUnappliedVerifications(
  previous: ReadonlyMap<string, string>,
  liveIds: ReadonlySet<string>
): ReadonlyMap<string, string> {
  for (const id of previous.keys()) {
    if (liveIds.has(id)) continue;
    const next = new Map(previous);
    for (const staleId of next.keys()) {
      if (!liveIds.has(staleId)) next.delete(staleId);
    }
    return next;
  }
  return previous;
}

export function useWorktreeReview({
  userId,
  organizationId,
  worktreeId: selectedWorktreeId,
  activeKiloSessionId,
  activeSessionConfig,
  enabled,
  worktreeChats,
  deletingSessionIds,
  api,
  onAccepted,
}: {
  userId?: string;
  organizationId?: string;
  worktreeId: string | null;
  activeKiloSessionId: string | null;
  activeSessionConfig?: SessionConfig | null;
  enabled: boolean;
  worktreeChats: readonly StoredSession[];
  deletingSessionIds: readonly string[];
  api: WorktreeReviewSendApi;
  onAccepted: (destinationKiloSessionId: string) => void;
}) {
  const trpc = useTRPC();
  const trpcClient = useRawTRPCClient();
  const queryClient = useQueryClient();
  const parsedWorktreeId = cloudAgentWorktreeIdSchema.safeParse(selectedWorktreeId);
  const worktreeId = parsedWorktreeId.success ? parsedWorktreeId.data : null;
  const deletingRef = useRef(deletingSessionIds);
  deletingRef.current = deletingSessionIds;
  const [store] = useState(() => createWorktreeReviewStore(createWorktreeReviewPersistence()));
  const [verificationLimiter] = useState(() =>
    createConcurrencyLimiter(WORKTREE_REVIEW_MAX_CONCURRENT_FILE_FETCHES)
  );
  const drafts = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const scope = useMemo<WorktreeReviewScope | null>(
    () =>
      userId && worktreeId
        ? {
            userId,
            organizationId,
            workspaceScope: `worktree:${worktreeId}`,
          }
        : null,
    [userId, organizationId, worktreeId]
  );
  const key = scope ? worktreeReviewScopeKey(scope) : null;
  const draft = useMemo(
    () => scope && (drafts.get(worktreeReviewScopeKey(scope)) ?? createWorktreeReviewDraft(scope)),
    [drafts, scope]
  );
  const hydration = key ? store.getHydration(key) : 'ready';
  useEffect(() => {
    if (scope) store.getDraft(scope);
  }, [scope, store]);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const isOpen = key !== null && openKey === key;
  useEffect(() => {
    if (isOpen && (draft?.comments.length ?? 0) === 0) setOpenKey(null);
  }, [draft?.comments.length, isOpen]);
  const identity = JSON.stringify([userId, organizationId]);
  const identityRef = useRef({ identity, generation: 0 });
  if (identityRef.current.identity !== identity) {
    identityRef.current = { identity, generation: identityRef.current.generation + 1 };
  }
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const flush = () => {
      void store.flushPersistence();
      queueMicrotask(() => {
        void store.flushPersistence();
      });
    };
    const flushIfHidden = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', flushIfHidden);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', flushIfHidden);
      void store.flushPersistence();
      queueMicrotask(() => {
        void store.flushPersistence();
      });
    };
  }, [store]);

  const sessions = useQuery({
    ...trpc.cliSessionsV2.list.queryOptions(
      userId && worktreeId
        ? {
            organizationId: organizationId ?? null,
            worktreeId,
            limit: 200,
            orderBy: 'updated_at',
          }
        : skipToken
    ),
    enabled: enabled && Boolean(scope),
    staleTime: WORKTREE_REVIEW_SESSION_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const authoritativeSessions = sessions.isError ? [] : (sessions.data?.cliSessions ?? []);
  const destinations = useMemo<WorktreeReviewDestination[]>(
    () =>
      enabled
        ? worktreeChats.flatMap(chat => {
            const saved = authoritativeSessions.find(
              session =>
                session.session_id === chat.sessionId &&
                session.organization_id === (organizationId ?? null) &&
                session.cloud_agent_worktree_id === worktreeId &&
                isControlPlaneSessionId(session.cloud_agent_session_id ?? '') &&
                session.created_on_platform === 'cloud-agent-web' &&
                !session.parent_session_id
            );
            return saved?.cloud_agent_session_id && !deletingSessionIds.includes(chat.sessionId)
              ? [
                  {
                    sessionId: chat.sessionId,
                    cloudAgentSessionId: saved.cloud_agent_session_id,
                    title: chat.prompt,
                  },
                ]
              : [];
          })
        : [],
    [authoritativeSessions, deletingSessionIds, enabled, organizationId, worktreeChats, worktreeId]
  );

  const sources = useMemo(() => getWorktreeReviewSourceSessionIds(draft), [draft]);
  const accessibleSource =
    enabled && scope && userId && worktreeId
      ? (sources.find(
          source =>
            isControlPlaneSessionId(source) &&
            destinations.some(destination => destination.cloudAgentSessionId === source)
        ) ?? null)
      : null;
  const savedChangesQueryKey =
    accessibleSource && userId && worktreeId
      ? getWorktreeChangesQueryKey({
          userId,
          organizationId,
          worktreeId,
          cloudAgentSessionId: accessibleSource,
        })
      : null;
  const savedCaptureQueries: UseQueryOptions<
    GetWorktreeChangesOutput,
    Error,
    GetWorktreeChangesOutput,
    QueryKey
  >[] =
    accessibleSource && savedChangesQueryKey
      ? [
          {
            queryKey: savedChangesQueryKey,
            ...worktreeReviewSavedReadOptions<QueryKey>(
              ({ signal }) =>
                organizationId
                  ? trpcClient.organizations.cloudAgentNext.getWorktreeChanges.query(
                      { organizationId, cloudAgentSessionId: accessibleSource },
                      { signal, context: { skipBatch: true } }
                    )
                  : trpcClient.cloudAgentNext.getWorktreeChanges.query(
                      { cloudAgentSessionId: accessibleSource },
                      { signal, context: { skipBatch: true } }
                    ),
              { requireCapture: false }
            ),
            enabled: true,
            staleTime: WORKTREE_REVIEW_SAVED_CAPTURE_STALE_TIME_MS,
            refetchOnMount: true,
            refetchOnWindowFocus: isOpen,
            refetchOnReconnect: isOpen,
            retry: false,
          },
        ]
      : [];
  const savedCaptures = useQueries({ queries: savedCaptureQueries });
  const sharedSnapshot = savedCaptures[0]?.isSuccess
    ? (savedCaptures[0].data?.snapshot ?? null)
    : null;
  const snapshotIndex = useMemo(
    () => createWorktreeReviewSnapshotIndex(sharedSnapshot),
    [
      sharedSnapshot,
      sharedSnapshot?.revision,
      sharedSnapshot?.capturedAt,
      sharedSnapshot?.comparison,
      sharedSnapshot?.truncated,
      sharedSnapshot?.files,
    ]
  );
  const latestSnapshots = useMemo(() => {
    const snapshots = new Map<string, NonNullable<GetWorktreeChangesOutput['snapshot']> | null>();
    for (const source of sources) {
      const accessible = destinations.some(
        destination => destination.cloudAgentSessionId === source
      );
      snapshots.set(source, scope && accessible ? sharedSnapshot : null);
    }
    return snapshots;
  }, [destinations, scope, sharedSnapshot, sources]);
  const captures = useMemo(() => {
    const next = new Map<string, WorktreeReviewCapture | null>();
    for (const comment of draft?.comments ?? []) {
      const source = comment.anchor.capture.sourceCloudAgentSessionId;
      const snapshot = latestSnapshots.get(source) ?? null;
      const index = snapshot && snapshotIndex?.snapshot === snapshot ? snapshotIndex : null;
      if (!scope || !snapshot || !index) {
        next.set(comment.id, null);
        continue;
      }
      const listed = findWorktreeReviewSnapshotFile(
        index,
        comment.anchor.path,
        comment.anchor.capture.scope
      );
      next.set(
        comment.id,
        listed
          ? {
              ...scope,
              sourceCloudAgentSessionId: source,
              revision: listed.revision,
              scope: comment.anchor.capture.scope,
              capturedAt: snapshot.capturedAt,
              comparison: snapshot.comparison,
            }
          : null
      );
    }
    return next;
  }, [draft?.comments, latestSnapshots, scope, snapshotIndex]);
  const locked = Boolean(draft && draft.delivery.phase !== 'idle');
  const disabledReason = !enabled
    ? 'Reviews are available only in your editable worktree chats.'
    : hydration === 'pending'
      ? 'Restoring saved review…'
      : sessions.isError
        ? 'Could not verify access to this worktree. Reload the session list before sending.'
        : destinations.length === 0
          ? 'No eligible destination chat is available in this worktree.'
          : locked
            ? 'This review is locked until delivery is confirmed.'
            : undefined;

  const setEditor = (editor: WorktreeReviewEditor | null) => {
    if (scope && !locked && (!editor || !disabledReason)) store.setEditor(scope, editor);
  };
  const saveEditor = () => {
    if (scope && !disabledReason) store.saveEditor(scope, uuidv4());
  };
  const removeComment = (id: string) => {
    if (scope && !locked) return store.removeComment(scope, id);
    return false;
  };
  const discardDraft = () => {
    if (scope && !locked) {
      store.discardDraft(scope);
      setOpenKey(null);
    }
  };
  const bindings: WorktreeFileReviewBindings = {
    comments: draft?.comments ?? [],
    editor: draft?.editor ?? null,
    disabledReason,
    error: draft?.error,
    onEditorChange: setEditor,
    onSaveEditor: saveEditor,
    onRemoveComment: removeComment,
    onReplacePathComments: (path, comments) => {
      if (scope && !locked) store.replacePathComments(scope, path, comments);
    },
  };

  const fetchWorktreeReviewFile = async (
    source: string,
    {
      path,
      revision,
      scope: fileScope,
    }: { path: string; revision: number; scope?: WorktreeFileQuery['scope'] }
  ) => {
    const options = organizationId
      ? trpc.organizations.cloudAgentNext.getWorktreeFile.queryOptions({
          organizationId,
          cloudAgentSessionId: source,
          path,
          scope: fileScope,
          expectedRevision: revision,
        })
      : trpc.cloudAgentNext.getWorktreeFile.queryOptions({
          cloudAgentSessionId: source,
          path,
          scope: fileScope,
          expectedRevision: revision,
        });
    return queryClient.query(options);
  };

  const applyWorktreeReviewRebases = (
    updates: ReadonlyArray<{
      dispatched: WorktreeReviewComment;
      rebased: WorktreeReviewComment;
    }>
  ) => {
    if (!scope || updates.length === 0) return;
    const current = store.getDraft(scope);
    const replacementsByPath = new Map<string, Map<string, WorktreeReviewComment>>();
    for (const { dispatched, rebased } of updates) {
      const existing = current.comments.find(comment => comment.id === dispatched.id);
      if (!existing || existing.anchor.path !== dispatched.anchor.path) continue;
      if (!sameWorktreeReviewCapture(existing.anchor.capture, dispatched.anchor.capture)) continue;
      if (rebased.anchor.path !== existing.anchor.path) continue;
      let replacements = replacementsByPath.get(rebased.anchor.path);
      if (!replacements) {
        replacements = new Map();
        replacementsByPath.set(rebased.anchor.path, replacements);
      }
      replacements.set(rebased.id, rebased);
    }
    for (const [path, replacements] of replacementsByPath) {
      const group = current.comments.filter(comment => comment.anchor.path === path);
      let changed = false;
      const next = group.map(comment => {
        const rebased = replacements.get(comment.id);
        if (!rebased) return comment;
        changed = true;
        return { ...comment, anchor: rebased.anchor };
      });
      if (changed) store.replacePathComments(scope, path, next);
    }
  };

  const verificationRecords = useRef(new Map<string, WorktreeReviewVerificationRecord>());
  const verificationScopeKey = useRef<string | null>(null);
  const capturesRef = useRef(captures);
  const snapshotsRef = useRef(latestSnapshots);
  const fetchFileRef = useRef(fetchWorktreeReviewFile);
  const applyRebaseRef = useRef(applyWorktreeReviewRebases);
  const isOpenRef = useRef(isOpen);
  const scopeKeyRef = useRef<string | null>(scope ? worktreeReviewScopeKey(scope) : null);
  const commentIdsRef = useRef(new Set((draft?.comments ?? []).map(comment => comment.id)));
  capturesRef.current = captures;
  snapshotsRef.current = latestSnapshots;
  fetchFileRef.current = fetchWorktreeReviewFile;
  applyRebaseRef.current = applyWorktreeReviewRebases;
  isOpenRef.current = isOpen;
  scopeKeyRef.current = scope ? worktreeReviewScopeKey(scope) : null;
  commentIdsRef.current = new Set((draft?.comments ?? []).map(comment => comment.id));
  const verificationSignatures = useMemo(() => {
    const signatures = new Map<string, string>();
    for (const comment of draft?.comments ?? []) {
      const capture = captures.get(comment.id) ?? null;
      if (!capture || getWorktreeReviewFreshness(comment, capture) !== 'stale') continue;
      signatures.set(comment.id, worktreeReviewVerificationSignature(comment, capture));
    }
    return signatures;
  }, [captures, draft?.comments]);
  const verificationInputKey = useMemo(() => {
    const keyParts: string[] = [];
    for (const [source, snapshot] of latestSnapshots) {
      const snapshotKey =
        snapshot && snapshotIndex?.snapshot === snapshot ? snapshotIndex.verificationKey : '';
      keyParts.push(`${source}\0${snapshotKey}`);
    }
    return keyParts.join('\n');
  }, [latestSnapshots, snapshotIndex]);
  const [unappliedVerifications, setUnappliedVerifications] = useState<ReadonlyMap<string, string>>(
    new Map()
  );
  useEffect(() => {
    const comments = draft?.comments ?? [];
    const liveIds = new Set(comments.map(comment => comment.id));
    const scopeKey = scope ? worktreeReviewScopeKey(scope) : null;
    if (verificationScopeKey.current !== scopeKey) {
      verificationScopeKey.current = scopeKey;
      verificationRecords.current.clear();
      setUnappliedVerifications(previous => (previous.size === 0 ? previous : new Map()));
    }
    deleteAbsentIds(verificationRecords.current, liveIds);
    setUnappliedVerifications(previous => pruneUnappliedVerifications(previous, liveIds));
    if (!isOpen || !scope || hydration !== 'ready') return;

    let cancelled = false;
    const aborter = new AbortController();
    const cancellationError = createAbortError();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const pendingRetries: Array<(retry: boolean) => void> = [];
    const started = new Map<string, string>();
    const releaseInflight = (id: string, signature: string) => {
      const current = verificationRecords.current.get(id);
      if (current?.phase === 'inflight' && current.signature === signature) {
        verificationRecords.current.delete(id);
      }
    };
    const forgetUnapplied = (id: string) => {
      setUnappliedVerifications(previous => {
        if (!previous.has(id)) return previous;
        const next = new Map(previous);
        next.delete(id);
        return next;
      });
    };
    const stillCurrent = (id: string, signature: string, capture: WorktreeReviewCapture) => {
      if (cancelled || scopeKeyRef.current !== scopeKey || !commentIdsRef.current.has(id)) {
        return false;
      }
      const record = verificationRecords.current.get(id);
      if (!record || record.signature !== signature) return false;
      const currentCapture = capturesRef.current.get(id) ?? null;
      return currentCapture !== null && sameWorktreeReviewCapture(currentCapture, capture);
    };

    type Entry = {
      comment: WorktreeReviewComment;
      commentId: string;
      signature: string;
      capture: WorktreeReviewCapture;
    };
    const groups = new Map<
      string,
      {
        snapshot: NonNullable<GetWorktreeChangesOutput['snapshot']>;
        entries: Entry[];
      }
    >();
    for (const comment of comments) {
      const source = comment.anchor.capture.sourceCloudAgentSessionId;
      const capture = capturesRef.current.get(comment.id) ?? null;
      if (!capture || getWorktreeReviewFreshness(comment, capture) !== 'stale') continue;
      const snapshot = snapshotsRef.current.get(source);
      if (!snapshot) continue;
      const signature = verificationSignatures.get(comment.id);
      if (signature === undefined) continue;
      if (verificationRecords.current.get(comment.id)?.signature === signature) continue;
      verificationRecords.current.set(comment.id, { signature, phase: 'inflight' });
      started.set(comment.id, signature);
      const groupKey = JSON.stringify([
        source,
        comment.anchor.path,
        capture.revision,
        capture.scope ?? null,
      ]);
      let group = groups.get(groupKey);
      if (!group) {
        group = { snapshot, entries: [] };
        groups.set(groupKey, group);
      }
      group.entries.push({ comment, commentId: comment.id, signature, capture });
    }

    for (const group of groups.values()) {
      void (async () => {
        let active: Entry[] = group.entries;
        for (let attempt = 0; ; attempt += 1) {
          const currentEntries: Entry[] = [];
          for (const entry of active) {
            if (stillCurrent(entry.commentId, entry.signature, entry.capture)) {
              currentEntries.push(entry);
            } else if (!cancelled) {
              releaseInflight(entry.commentId, entry.signature);
            }
          }
          active = currentEntries;
          if (active.length === 0) return;
          const snapshot = group.snapshot;
          const results = await verificationLimiter(() => {
            if (cancelled || aborter.signal.aborted) {
              return Promise.resolve(
                active.map((): WorktreeReviewVerification => ({ status: 'unverified' }))
              );
            }
            const hasCurrentEntry = active.some(entry =>
              stillCurrent(entry.commentId, entry.signature, entry.capture)
            );
            if (!hasCurrentEntry) {
              return Promise.resolve(
                active.map((): WorktreeReviewVerification => ({ status: 'unverified' }))
              );
            }
            return verifyWorktreeReviewComments({
              comments: active.map(entry => entry.comment),
              scope,
              snapshotForSource: () => snapshot,
              snapshotIndex: snapshotIndex?.snapshot === snapshot ? snapshotIndex : null,
              fetchFile: input => {
                if (cancelled || aborter.signal.aborted) throw cancellationError;
                return fetchFileRef.current(input.sourceCloudAgentSessionId, input);
              },
            });
          }, aborter.signal).catch(() =>
            active.map((): WorktreeReviewVerification => ({ status: 'unverified' }))
          );
          const retryEntries: Entry[] = [];
          const appliedUpdates: Array<{
            dispatched: WorktreeReviewComment;
            rebased: WorktreeReviewComment;
          }> = [];
          const unappliedUpdates: Array<{ commentId: string; signature: string }> = [];
          for (let index = 0; index < active.length; index += 1) {
            const entry = active[index];
            const result = results[index];
            if (!entry || !result) continue;
            if (!stillCurrent(entry.commentId, entry.signature, entry.capture)) continue;
            if (result.status === 'applied') {
              verificationRecords.current.set(entry.commentId, {
                signature: entry.signature,
                phase: 'settled',
              });
              appliedUpdates.push({ dispatched: entry.comment, rebased: result.comment });
              forgetUnapplied(entry.commentId);
              continue;
            }
            if (result.status === 'unapplied') {
              verificationRecords.current.set(entry.commentId, {
                signature: entry.signature,
                phase: 'settled',
              });
              unappliedUpdates.push({
                commentId: entry.commentId,
                signature: entry.signature,
              });
              continue;
            }
            retryEntries.push(entry);
          }
          if (appliedUpdates.length > 0) applyRebaseRef.current(appliedUpdates);
          if (unappliedUpdates.length > 0) {
            setUnappliedVerifications(previous => {
              let next: Map<string, string> | null = null;
              for (const { commentId, signature } of unappliedUpdates) {
                if ((next ?? previous).get(commentId) === signature) continue;
                next = new Map(next ?? previous).set(commentId, signature);
              }
              return next ?? previous;
            });
          }
          if (retryEntries.length === 0) return;
          const delay = WORKTREE_REVIEW_UNVERIFIED_RETRY_DELAYS_MS[attempt];
          if (delay === undefined || !isOpenRef.current) {
            for (const entry of retryEntries) {
              releaseInflight(entry.commentId, entry.signature);
              forgetUnapplied(entry.commentId);
            }
            return;
          }
          const retry = await new Promise<boolean>(resolve => {
            pendingRetries.push(resolve);
            const timer = setTimeout(() => {
              timers.delete(timer);
              resolve(!cancelled && isOpenRef.current);
            }, delay);
            timers.add(timer);
          });
          if (!retry) {
            if (!cancelled) {
              for (const entry of retryEntries) releaseInflight(entry.commentId, entry.signature);
            }
            return;
          }
          active = retryEntries;
        }
      })();
    }

    return () => {
      cancelled = true;
      aborter.abort();
      for (const timer of timers) clearTimeout(timer);
      for (const resolve of pendingRetries) resolve(false);
      for (const [id, signature] of started) releaseInflight(id, signature);
    };
  }, [draft?.comments, hydration, isOpen, scope, verificationInputKey, verificationSignatures]);
  const unappliedCommentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const comment of draft?.comments ?? []) {
      const source = comment.anchor.capture.sourceCloudAgentSessionId;
      const snapshot = latestSnapshots.get(source) ?? null;
      const index = snapshot && snapshotIndex?.snapshot === snapshot ? snapshotIndex : null;
      const absent = index
        ? isWorktreeReviewFileAbsentFromIndex(comment, index)
        : isWorktreeReviewFileAbsent(comment, snapshot);
      if (absent) {
        ids.add(comment.id);
        continue;
      }
      const signature = unappliedVerifications.get(comment.id);
      if (signature === undefined) continue;
      if (verificationSignatures.get(comment.id) !== signature) continue;
      ids.add(comment.id);
    }
    return ids;
  }, [
    draft?.comments,
    latestSnapshots,
    snapshotIndex,
    unappliedVerifications,
    verificationSignatures,
  ]);

  const pending = [...drafts.values()].some(hasPendingWorktreeReview);
  useEffect(() => {
    if (!pending) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    const beforeLinkNavigation = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (
        !(link instanceof HTMLAnchorElement) ||
        link.hasAttribute('download') ||
        (link.target && link.target !== '_self')
      )
        return;
      const next = new URL(link.href, window.location.href);
      const nextSessionId = next.searchParams.get('sessionId');
      if (
        next.origin === window.location.origin &&
        next.pathname === window.location.pathname &&
        (!nextSessionId || isNewSession(nextSessionId))
      )
        return;
      if (
        window.confirm(
          'Leave this page? Unsent review comments are saved in this browser; unresolved delivery state will be lost.'
        )
      )
        return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('click', beforeLinkNavigation, true);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('click', beforeLinkNavigation, true);
    };
  }, [pending]);

  const canSubmit = enabled && !deletingSessionIds.includes(draft?.destinationKiloSessionId ?? '');
  const send = async () => {
    if (!scope || !draft || !canSubmit || !worktreeId) return;
    const generation = identityRef.current.generation;
    const isScopeCurrent = () =>
      mounted.current &&
      identityRef.current.identity === identity &&
      identityRef.current.generation === generation;
    await store.send({
      scope,
      activeKiloSessionId,
      activeSessionConfig,
      isScopeCurrent,
      prepare: async (frozenDraft, configuration) => {
        const [latestSessions, [latestCapture]] = await Promise.all([
          sessions.refetch(),
          Promise.all(savedCaptures.map(query => query.refetch())),
        ]);
        const target =
          latestSessions.isSuccess &&
          latestSessions.data?.cliSessions.find(
            session =>
              session.session_id === frozenDraft.destinationKiloSessionId &&
              session.organization_id === (organizationId ?? null) &&
              session.cloud_agent_worktree_id === worktreeId &&
              isControlPlaneSessionId(session.cloud_agent_session_id ?? '') &&
              session.created_on_platform === 'cloud-agent-web' &&
              !session.parent_session_id
          );
        if (!target || deletingRef.current.includes(target.session_id)) {
          return {
            ok: false,
            error:
              'The selected chat is no longer available. Choose an eligible chat in this worktree.',
          };
        }
        const latestSnapshotFor = (source: string) => {
          const accessible =
            latestSessions.isSuccess &&
            latestSessions.data?.cliSessions.some(
              session => session.cloud_agent_session_id === source
            );
          return accessible && latestCapture?.isSuccess
            ? (latestCapture.data?.snapshot ?? null)
            : null;
        };
        const latestSnapshot = latestCapture?.isSuccess
          ? (latestCapture.data?.snapshot ?? null)
          : null;
        const latestSnapshotIndex = createWorktreeReviewSnapshotIndex(latestSnapshot);
        const verificationResults = await verifyWorktreeReviewComments({
          comments: frozenDraft.comments,
          scope,
          snapshotForSource: latestSnapshotFor,
          snapshotIndex: latestSnapshotIndex,
          fetchFile: input =>
            fetchWorktreeReviewFile(input.sourceCloudAgentSessionId, {
              path: input.path,
              revision: input.revision,
              scope: input.scope,
            }),
          maxConcurrency: WORKTREE_REVIEW_MAX_CONCURRENT_FILE_FETCHES,
        });
        const rebased: WorktreeReviewComment[] = [];
        for (const result of verificationResults) {
          if (result.status === 'applied') rebased.push(result.comment);
        }
        if (rebased.length !== frozenDraft.comments.length) {
          return {
            ok: false,
            error:
              'Some comments could not be applied to the current saved capture. Remove or update them before sending.',
          };
        }
        const serialized = serializeWorktreeReview(rebased, {
          overall: frozenDraft.overall,
        });
        if (!serialized.ok) return serialized;
        if (!isScopeCurrent())
          return { ok: false, error: 'The account or organization changed. Review was not sent.' };
        const submission = await api.prepareReviewSubmission({
          destinationKiloSessionId: target.session_id,
          expectedWorktreeId: worktreeId,
          prompt: serialized.value,
          configuration,
        });
        if (deletingRef.current.includes(target.session_id)) {
          return { ok: false, error: 'The selected chat is being deleted. Review was not sent.' };
        }
        return { ok: true, value: submission };
      },
      submit: api.submitReview,
      onAccepted: destination => {
        setOpenKey(null);
        onAccepted(destination);
      },
    });
  };

  useEffect(() => {
    if (!scope || !key || !isOpen || hydration === 'pending') return;
    const current = store.getDraft(scope);
    if (current.delivery.phase !== 'idle') return;
    if (
      current.destinationKiloSessionId &&
      destinations.some(destination => destination.sessionId === current.destinationKiloSessionId)
    )
      return;
    if (destinations.length === 1) store.setDestination(scope, destinations[0].sessionId);
  }, [destinations, hydration, isOpen, key, scope, store]);

  return {
    scope,
    draft,
    bindings,
    destinations,
    unappliedCommentIds,
    locked,
    disabledReason,
    canSubmit,
    visible: Boolean(scope && (draft?.comments.length ?? 0) > 0),
    open: isOpen,
    setOpen(open: boolean) {
      if (open && key !== null) {
        void sessions.refetch();
        const now = Date.now();
        for (const query of savedCaptures) {
          if (now - query.dataUpdatedAt >= WORKTREE_REVIEW_SAVED_CAPTURE_STALE_TIME_MS) {
            void query.refetch();
          }
        }
      }
      setOpenKey(open ? key : null);
    },
    setDestination(destination: string) {
      if (scope && destinations.some(candidate => candidate.sessionId === destination))
        store.setDestination(scope, destination);
    },
    setAllowOlderCapture(allow: boolean) {
      if (scope) store.setAllowOlderCapture(scope, allow);
    },
    setOverall(overall: string) {
      if (scope) store.setOverall(scope, overall);
    },
    editComment(comment: WorktreeReviewComment) {
      setEditor({ commentId: comment.id, anchor: comment.anchor, text: comment.text });
    },
    removeComment,
    discardDraft,
    setEditor,
    saveEditor,
    send,
  };
}
