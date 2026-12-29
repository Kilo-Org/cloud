/* eslint-disable max-lines -- review draft, background comment verification, retry and send share one attempt state machine. */
// The review a reader builds on a session's diff: the draft comments, the line
// comment being written, and the one message the whole draft is sent as.

import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import * as Crypto from 'expo-crypto';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/dialog';
import { normalizeAgentMode } from '@/components/agents/mode-normalize';
import {
  addSessionChangesComment,
  buildSessionChangesReviewPrompt,
  EMPTY_SESSION_CHANGES_DRAFT,
  getSessionChangesReviewBlock,
  removeSessionChangesComment,
  sessionChangesAnchorForLine,
  type SessionChangesCommentStatus,
  type SessionChangesCommentVerification,
  sessionChangesCurrentCaptureForComment,
  type SessionChangesDestination,
  type SessionChangesDraft,
  type SessionChangesFile,
  type SessionChangesFilePatch,
  sessionChangesQuoteLineIndexFromPatch,
  type SessionChangesResolvedQuoteLine,
  type SessionChangesReviewDestinationPicker,
  sessionChangesReviewDestinations,
  type SessionChangesReviewLine,
  sessionChangesReviewLineKey,
  type SessionChangesReviewSend,
  sessionChangesReviewSend,
  type SessionChangesSnapshot,
  sessionChangesStaleCommentIds,
  validateSessionChangesReviewDestination,
  verifySessionChangesComments,
} from '@/lib/session-changes-review';
import { trpcClient } from '@/lib/trpc';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import { generateMessageId } from '@kilocode/cloud-agent-sdk/message-id';
import {
  sameWorktreeReviewCapture,
  type WorktreeReviewAnchor,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
  type WorktreeReviewQuoteLine,
} from '@kilocode/app-shared/worktree-review';

type CommentTarget = { anchor: WorktreeReviewAnchor; existingId: string | undefined };

type ReviewDestinationListedSession = Parameters<
  typeof validateSessionChangesReviewDestination
>[0]['session'];

type ReviewDestinationWorktreeId = NonNullable<
  Parameters<typeof trpcClient.cliSessionsV2.list.query>[0]['worktreeId']
>;

async function findReviewDestinationSession({
  organizationId,
  worktreeId,
  sessionId,
  cursor,
  pagesRemaining = 25,
}: {
  organizationId: string | null;
  worktreeId: ReviewDestinationWorktreeId;
  sessionId: string;
  cursor?: string | undefined;
  pagesRemaining?: number;
}): Promise<ReviewDestinationListedSession | undefined> {
  if (pagesRemaining <= 0) {
    return undefined;
  }
  const response = await trpcClient.cliSessionsV2.list.query({
    organizationId,
    worktreeId,
    limit: 200,
    orderBy: 'updated_at',
    includeChildren: false,
    ...(cursor === undefined ? {} : { cursor }),
  });
  const listed = response.cliSessions.find(candidate => candidate.session_id === sessionId);
  if (listed !== undefined || response.nextCursor === null || pagesRemaining === 1) {
    return listed;
  }
  return findReviewDestinationSession({
    organizationId,
    worktreeId,
    sessionId,
    cursor: response.nextCursor,
    pagesRemaining: pagesRemaining - 1,
  });
}

export function useSessionChangesReview({
  draft,
  setDraft,
  snapshot,
  sessionId,
  sourceTitle,
  sourceCreatedOnPlatform,
  cloudAgentSessionId,
  organizationId,
  userId,
  worktreeId,
  mode,
  model,
  variant,
  openFile,
  patchState,
  capture,
  commentsForFile,
}: {
  draft: SessionChangesDraft;
  setDraft: (draft: SessionChangesDraft) => void;
  snapshot: SessionChangesSnapshot | null;
  sessionId?: string | undefined;
  sourceTitle?: string | null | undefined;
  sourceCreatedOnPlatform?: string | null | undefined;
  cloudAgentSessionId: string | null;
  organizationId: string | undefined;
  userId: string | undefined;
  worktreeId: string | null | undefined;
  mode: string | undefined;
  model: string | undefined;
  variant: string | undefined;
  openFile: SessionChangesFile | null;
  patchState: SessionChangesFilePatch | null;
  capture: WorktreeReviewCapture | null;
  commentsForFile: WorktreeReviewComment[];
}) {
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();

  const [commentTarget, setCommentTarget] = useState<CommentTarget | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [selectedDestinationChoice, setSelectedDestinationChoice] =
    useState<SessionChangesDestination | null>(null);
  const [deliveryLocked, setDeliveryLocked] = useState(false);
  const deliveryAttemptRef = useRef<{
    destination: SessionChangesDestination;
    messageId: string;
  } | null>(null);
  const [commentError, setCommentError] = useState<string | undefined>(undefined);
  const [sendError, setSendError] = useState<string | undefined>(undefined);
  const [sent, setSent] = useState(false);
  const [commentStatuses, setCommentStatuses] = useState<
    ReadonlyMap<string, SessionChangesCommentStatus>
  >(new Map());
  const [retryNonce, setRetryNonce] = useState(0);
  const [sendingVerification, setSendingVerification] = useState(false);
  const sendRef = useRef<SessionChangesReviewSend | null>(null);
  const patchLineIndexRef = useRef<{
    patch: string;
    index: ReadonlyMap<string, WorktreeReviewQuoteLine>;
  } | null>(null);
  if (
    patchLineIndexRef.current !== null &&
    (patchState?.status !== 'available' || patchLineIndexRef.current.patch !== patchState.patch)
  ) {
    patchLineIndexRef.current = null;
  }

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const setDraftRef = useRef(setDraft);
  setDraftRef.current = setDraft;
  // Keep the ref ahead of React's commit so a verification that resolves between
  // a draft mutation and its render merges with that mutation instead of the old draft.
  const writeDraft = useCallback((nextDraft: SessionChangesDraft) => {
    draftRef.current = nextDraft;
    setDraftRef.current(nextDraft);
  }, []);
  const snapshotKey = useMemo(
    () =>
      JSON.stringify([
        cloudAgentSessionId,
        organizationId ?? null,
        userId ?? null,
        worktreeId ?? null,
        snapshot === null
          ? null
          : [
              snapshot.revision,
              snapshot.capturedAt,
              snapshot.comparison.baseRef,
              snapshot.comparison.mergeBase,
              snapshot.comparison.head,
              snapshot.truncated,
              snapshot.files.map(file => [file.path, file.scope ?? null, file.revision]),
            ],
      ]),
    [snapshot, cloudAgentSessionId, organizationId, userId, worktreeId]
  );
  const contextRef = useRef({
    snapshot,
    snapshotKey,
    userId,
    organizationId,
    cloudAgentSessionId,
    worktreeId,
  });
  contextRef.current = {
    snapshot,
    snapshotKey,
    userId,
    organizationId,
    cloudAgentSessionId,
    worktreeId,
  };
  const parsedWorktreeId = useMemo(() => {
    if (worktreeId === null || worktreeId === undefined || worktreeId.length === 0) {
      return null;
    }
    const parsed = cloudAgentWorktreeIdSchema.safeParse(worktreeId);
    return parsed.success ? parsed.data : null;
  }, [worktreeId]);
  const hasWorktreeReview = cloudAgentSessionId !== null && parsedWorktreeId !== null;
  const destinationQuery = useInfiniteQuery({
    queryKey: [
      'session-changes',
      'review-destinations',
      userId ?? null,
      organizationId ?? null,
      parsedWorktreeId,
    ],
    enabled: reviewOpen && hasWorktreeReview && userId !== undefined,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      if (parsedWorktreeId === null) {
        throw new Error('No worktree');
      }
      return trpcClient.cliSessionsV2.list.query({
        organizationId: organizationId ?? null,
        worktreeId: parsedWorktreeId,
        limit: 50,
        orderBy: 'updated_at',
        includeChildren: false,
        ...(pageParam === undefined ? {} : { cursor: pageParam }),
      });
    },
    getNextPageParam: lastPage => lastPage.nextCursor ?? undefined,
    staleTime: 0,
    retry: false,
  });
  const listedSessions = useMemo(
    () => destinationQuery.data?.pages.flatMap(page => page.cliSessions) ?? [],
    [destinationQuery.data]
  );
  const currentDestination = useMemo(
    () =>
      sessionId === undefined || cloudAgentSessionId === null || parsedWorktreeId === null
        ? null
        : {
            sessionId,
            cloudAgentSessionId,
            organizationId,
            worktreeId: parsedWorktreeId,
            title: sourceTitle,
            createdOnPlatform: sourceCreatedOnPlatform,
          },
    [
      sessionId,
      cloudAgentSessionId,
      organizationId,
      parsedWorktreeId,
      sourceTitle,
      sourceCreatedOnPlatform,
    ]
  );
  const destinations = useMemo(
    () =>
      hasWorktreeReview
        ? sessionChangesReviewDestinations({
            sessions: listedSessions,
            current: currentDestination,
            organizationId,
            worktreeId: parsedWorktreeId,
          })
        : [],
    [currentDestination, hasWorktreeReview, listedSessions, organizationId, parsedWorktreeId]
  );
  const defaultDestination = useMemo(() => {
    if (!hasWorktreeReview) {
      return null;
    }
    const current = destinations.find(destination => destination.sessionId === sessionId);
    if (current !== undefined) {
      return current;
    }
    return destinations.length === 1 ? (destinations[0] ?? null) : null;
  }, [destinations, hasWorktreeReview, sessionId]);
  const resolvedDestination =
    selectedDestinationChoice === null
      ? defaultDestination
      : (destinations.find(
          destination => destination.sessionId === selectedDestinationChoice.sessionId
        ) ?? selectedDestinationChoice);
  const selectedDestination = deliveryLocked
    ? (deliveryAttemptRef.current?.destination ?? resolvedDestination)
    : resolvedDestination;
  const selectDestination = useCallback((destination: SessionChangesDestination) => {
    if (deliveryAttemptRef.current !== null) {
      return;
    }
    setSelectedDestinationChoice(destination);
    setSendError(undefined);
  }, []);
  const fenceMatches = useCallback(
    (fence: {
      userId: string | undefined;
      organizationId: string | undefined;
      cloudAgentSessionId: string | null;
      worktreeId: string | null | undefined;
    }) => {
      const current = contextRef.current;
      return (
        current.userId === fence.userId &&
        (current.organizationId ?? null) === (fence.organizationId ?? null) &&
        current.cloudAgentSessionId === fence.cloudAgentSessionId &&
        (current.worktreeId ?? null) === (fence.worktreeId ?? null)
      );
    },
    []
  );
  const mountedRef = useRef(true);
  const isMounted = useCallback(() => mountedRef.current, []);
  // Background refreshes and send-time checks own separate attempts, so opening
  // the sheet or refreshing while a send awaits verification cannot cancel it.
  const backgroundRunTokenRef = useRef(0);
  const sendRunTokenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      backgroundRunTokenRef.current += 1;
      sendRunTokenRef.current += 1;
    };
  }, []);

  const staleCommentIds = useMemo(
    () =>
      sessionChangesStaleCommentIds({
        draft,
        snapshot,
        userId,
        organizationId,
        cloudAgentSessionId,
        worktreeId,
      }),
    [draft, snapshot, userId, organizationId, cloudAgentSessionId, worktreeId]
  );
  const verificationIds = useMemo(() => {
    const ids = new Set<string>(staleCommentIds);
    for (const comment of draft.comments) {
      if (!ids.has(comment.id)) {
        const current = sessionChangesCurrentCaptureForComment({
          comment,
          snapshot,
          userId,
          organizationId,
          cloudAgentSessionId,
          worktreeId,
        });
        if (current === null || !sameWorktreeReviewCapture(comment.anchor.capture, current)) {
          ids.add(comment.id);
        }
      }
    }
    return ids;
  }, [
    staleCommentIds,
    draft.comments,
    snapshot,
    userId,
    organizationId,
    cloudAgentSessionId,
    worktreeId,
  ]);

  useEffect(() => {
    setCommentStatuses(prev => {
      if (prev.size === 0) {
        return prev;
      }
      let next: Map<string, SessionChangesCommentStatus> | null = null;
      for (const id of prev.keys()) {
        if (!(verificationIds.has(id) && draft.comments.some(comment => comment.id === id))) {
          next ??= new Map(prev);
          next.delete(id);
        }
      }
      return next ?? prev;
    });
  }, [draft.comments, verificationIds]);

  const verifyComments = useCallback(
    async (dispatched: readonly WorktreeReviewComment[], owner: 'background' | 'send') => {
      if (dispatched.length === 0) {
        return [];
      }
      const tokenRef = owner === 'send' ? sendRunTokenRef : backgroundRunTokenRef;
      const token = tokenRef.current + 1;
      tokenRef.current = token;
      const ids = dispatched.map(comment => comment.id);
      setCommentStatuses(prev => {
        let next: Map<string, SessionChangesCommentStatus> | null = null;
        for (const id of ids) {
          if ((next ?? prev).get(id) !== 'verifying') {
            next ??= new Map(prev);
            next.set(id, 'verifying');
          }
        }
        return next ?? prev;
      });
      const context = contextRef.current;
      const dispatchedSnapshotKey = context.snapshotKey;
      const results = await verifySessionChangesComments({
        comments: dispatched,
        snapshot: context.snapshot,
        userId: context.userId,
        organizationId: context.organizationId,
        cloudAgentSessionId: context.cloudAgentSessionId,
        worktreeId: context.worktreeId,
        fetchFile: input => {
          const body = {
            cloudAgentSessionId: input.cloudAgentSessionId,
            path: input.path,
            expectedRevision: input.expectedRevision,
            ...(input.scope === undefined ? {} : { scope: input.scope }),
          };
          return input.organizationId
            ? trpcClient.organizations.cloudAgentNext.getWorktreeFile.query({
                ...body,
                organizationId: input.organizationId,
              })
            : trpcClient.cloudAgentNext.getWorktreeFile.query(body);
        },
      }).catch((): SessionChangesCommentVerification[] =>
        dispatched.map(() => ({ status: 'unverified' }))
      );
      if (
        token !== tokenRef.current ||
        !mountedRef.current ||
        contextRef.current.snapshotKey !== dispatchedSnapshotKey
      ) {
        return null;
      }
      const touched = new Map<string, SessionChangesCommentStatus | null>();
      const replacements = new Map<string, WorktreeReviewComment>();
      const currentDraft = draftRef.current;
      const recordResult = (
        comment: WorktreeReviewComment,
        result: SessionChangesCommentVerification
      ): void => {
        const existing = currentDraft.comments.find(candidate => candidate.id === comment.id);
        if (
          existing === undefined ||
          existing.anchor.path !== comment.anchor.path ||
          !sameWorktreeReviewCapture(existing.anchor.capture, comment.anchor.capture)
        ) {
          return;
        }
        if (result.status !== 'applied') {
          touched.set(comment.id, result.status);
          return;
        }
        if (result.comment.anchor.path !== existing.anchor.path) {
          return;
        }
        replacements.set(comment.id, { ...existing, anchor: result.comment.anchor });
        touched.set(comment.id, null);
      };
      for (let index = 0; index < dispatched.length; index += 1) {
        const comment = dispatched[index];
        const result = results[index];
        if (comment !== undefined && result !== undefined) {
          recordResult(comment, result);
        }
      }
      if (replacements.size > 0) {
        const nextDraft: SessionChangesDraft = {
          ...currentDraft,
          comments: currentDraft.comments.map(
            candidate => replacements.get(candidate.id) ?? candidate
          ),
        };
        writeDraft(nextDraft);
      }
      if (touched.size > 0) {
        setCommentStatuses(prev => {
          let next: Map<string, SessionChangesCommentStatus> | null = null;
          for (const [id, status] of touched) {
            const current = (next ?? prev).get(id);
            if (status === null) {
              if (current !== undefined) {
                next ??= new Map(prev);
                next.delete(id);
              }
            } else if (current !== status) {
              next ??= new Map(prev);
              next.set(id, status);
            }
          }
          return next ?? prev;
        });
      }
      return results;
    },
    [writeDraft]
  );

  const snapshotKeyRef = useRef<string | null>(null);
  const reviewOpenRef = useRef(false);
  const retryNonceRef = useRef(0);

  useEffect(() => {
    const snapshotChanged = snapshotKeyRef.current !== snapshotKey;
    const opened = reviewOpen && !reviewOpenRef.current;
    const retried = retryNonceRef.current !== retryNonce;
    snapshotKeyRef.current = snapshotKey;
    reviewOpenRef.current = reviewOpen;
    retryNonceRef.current = retryNonce;
    if (!snapshotChanged && !opened && !retried) {
      return;
    }
    backgroundRunTokenRef.current += 1;
    if (snapshotChanged) {
      sendRunTokenRef.current += 1;
    }
    if (snapshot === null || verificationIds.size === 0) {
      return;
    }
    const dispatched = draftRef.current.comments.filter(comment => verificationIds.has(comment.id));
    if (dispatched.length === 0) {
      return;
    }
    void verifyComments(dispatched, 'background');
  }, [snapshotKey, snapshot, reviewOpen, retryNonce, verificationIds, verifyComments]);

  const retryVerification = useCallback(() => {
    setRetryNonce(current => current + 1);
  }, []);

  const sendMutation = useMutation({
    mutationFn: (input: {
      prompt: string;
      messageId: string;
      cloudAgentSessionId: string;
      organizationId: string | undefined;
      mode: string;
      model: string;
      variant: string | undefined;
    }) => {
      const body = {
        cloudAgentSessionId: input.cloudAgentSessionId,
        messageId: input.messageId,
        payload: {
          type: 'prompt' as const,
          prompt: input.prompt,
          mode: normalizeAgentMode(input.mode),
          model: input.model,
          ...(input.variant ? { variant: input.variant } : {}),
        },
      };
      if (input.organizationId) {
        return trpcClient.organizations.cloudAgentNext.sendMessage.mutate({
          ...body,
          organizationId: input.organizationId,
        });
      }
      return trpcClient.cloudAgentNext.sendMessage.mutate(body);
    },
  });

  const reviewBlock = hasWorktreeReview
    ? undefined
    : getSessionChangesReviewBlock({
        cloudAgentSessionId,
        mode,
        model,
      });

  const sendReview = async () => {
    if (sendMutation.isPending || sendingVerification) {
      return;
    }
    if (cloudAgentSessionId === null) {
      return;
    }
    if (!hasWorktreeReview && (!mode || !model)) {
      return;
    }
    const context = contextRef.current;
    const fence = {
      userId: context.userId,
      organizationId: context.organizationId,
      cloudAgentSessionId: context.cloudAgentSessionId,
      worktreeId: context.worktreeId,
    };
    const destinationForSend = hasWorktreeReview
      ? (deliveryAttemptRef.current?.destination ?? selectedDestination)
      : null;
    if (hasWorktreeReview && destinationForSend === null) {
      setSendError(t('agentChat.sessionChanges.noDestination'));
      return;
    }
    const worktreeIdForSend = hasWorktreeReview ? parsedWorktreeId : null;
    if (hasWorktreeReview && worktreeIdForSend === null) {
      setSendError(t('agentChat.sessionChanges.destinationUnavailable'));
      return;
    }
    const toVerify = draftRef.current.comments.filter(comment => {
      const current = sessionChangesCurrentCaptureForComment({
        comment,
        snapshot: context.snapshot,
        userId: context.userId,
        organizationId: context.organizationId,
        cloudAgentSessionId: context.cloudAgentSessionId,
        worktreeId: context.worktreeId,
      });
      return current === null || !sameWorktreeReviewCapture(comment.anchor.capture, current);
    });
    if (toVerify.length > 0) {
      setSendingVerification(true);
      let results: SessionChangesCommentVerification[] | null = null;
      try {
        results = await verifyComments(toVerify, 'send');
      } finally {
        setSendingVerification(false);
      }
      if (results === null) {
        setSendError(t('agentChat.sessionChanges.commentsUnverified'));
        return;
      }
      let hasUnapplied = false;
      let hasUnverified = false;
      const unresolvedStatus = (
        comment: WorktreeReviewComment,
        result: SessionChangesCommentVerification
      ): 'unapplied' | 'unverified' | null => {
        if (result.status === 'applied') {
          return null;
        }
        const live = draftRef.current.comments.find(candidate => candidate.id === comment.id);
        if (
          live === undefined ||
          live.anchor.path !== comment.anchor.path ||
          !sameWorktreeReviewCapture(live.anchor.capture, comment.anchor.capture)
        ) {
          return null;
        }
        return result.status;
      };
      for (let index = 0; index < toVerify.length; index += 1) {
        const comment = toVerify[index];
        const result = results[index];
        if (comment !== undefined && result !== undefined) {
          const status = unresolvedStatus(comment, result);
          if (status === 'unapplied') {
            hasUnapplied = true;
          } else if (status === 'unverified') {
            hasUnverified = true;
          }
        }
      }
      if (hasUnapplied || hasUnverified) {
        setSendError(
          hasUnapplied
            ? t('agentChat.sessionChanges.commentsNotApplied')
            : t('agentChat.sessionChanges.commentsUnverified')
        );
        return;
      }
    }
    if (!fenceMatches(fence) || !isMounted()) {
      setSendError(t('agentChat.sessionChanges.destinationUnavailable'));
      return;
    }
    const built = buildSessionChangesReviewPrompt(draftRef.current);
    if (!built.ok) {
      setSendError(built.error);
      return;
    }
    let targetCloudAgentSessionId = cloudAgentSessionId;
    let effectiveConfiguration = {
      mode: mode ?? '',
      model: model ?? '',
      variant,
    };
    if (hasWorktreeReview && destinationForSend !== null && worktreeIdForSend !== null) {
      try {
        const listed = await findReviewDestinationSession({
          organizationId: fence.organizationId ?? null,
          worktreeId: worktreeIdForSend,
          sessionId: destinationForSend.sessionId,
        });
        if (listed === undefined) {
          if (isMounted()) {
            setSendError(t('agentChat.sessionChanges.destinationUnavailable'));
          }
          return;
        }
        const runtimeRow = await trpcClient.cliSessionsV2.getWithRuntimeState.query({
          session_id: destinationForSend.sessionId,
        });
        if (!fenceMatches(fence) || !isMounted()) {
          if (isMounted()) {
            setSendError(t('agentChat.sessionChanges.destinationUnavailable'));
          }
          return;
        }
        const validated = validateSessionChangesReviewDestination({
          session: listed,
          destination: destinationForSend,
          runtimeRow,
          organizationId: fence.organizationId,
          userId: fence.userId,
          worktreeId: worktreeIdForSend,
        });
        if (!validated.ok) {
          setSendError(
            t(
              validated.reason === 'configuration'
                ? 'agentChat.sessionChanges.destinationConfigurationUnavailable'
                : 'agentChat.sessionChanges.destinationUnavailable'
            )
          );
          return;
        }
        targetCloudAgentSessionId = validated.cloudAgentSessionId;
        effectiveConfiguration = validated.configuration;
      } catch {
        if (isMounted()) {
          setSendError(t('agentChat.sessionChanges.destinationRefreshFailed'));
        }
        return;
      }
    }
    // One id per draft content: a retry after an ambiguous failure reuses it
    // so the worker cannot start a second turn; a changed draft mints a new one.
    const send = sessionChangesReviewSend(sendRef.current, built.prompt, generateMessageId);
    sendRef.current = send;
    if (hasWorktreeReview && destinationForSend !== null) {
      deliveryAttemptRef.current = {
        destination: destinationForSend,
        messageId: send.messageId,
      };
      setDeliveryLocked(true);
    }
    setSendError(undefined);
    sendMutation.mutate(
      {
        prompt: built.prompt,
        messageId: send.messageId,
        cloudAgentSessionId: targetCloudAgentSessionId,
        organizationId: fence.organizationId,
        mode: effectiveConfiguration.mode,
        model: effectiveConfiguration.model,
        variant: effectiveConfiguration.variant,
      },
      {
        onSuccess: () => {
          if (!fenceMatches(fence)) {
            return;
          }
          sendRef.current = null;
          deliveryAttemptRef.current = null;
          setDeliveryLocked(false);
          backgroundRunTokenRef.current += 1;
          sendRunTokenRef.current += 1;
          writeDraft(EMPTY_SESSION_CHANGES_DRAFT);
          setCommentStatuses(prev => (prev.size === 0 ? prev : new Map()));
          setReviewOpen(false);
          setSent(true);
        },
        onError: error => {
          if (mountedRef.current) {
            setSendError(error.message);
          }
        },
      }
    );
  };

  const discardReview = () => {
    const unconfirmed = deliveryAttemptRef.current !== null;
    confirm({
      title: t('agentChat.sessionChanges.discardReviewTitle'),
      message: t(
        unconfirmed
          ? 'agentChat.sessionChanges.discardUnconfirmedMessage'
          : 'agentChat.sessionChanges.discardReviewMessage'
      ),
      confirmLabel: t('common.discard'),
      onConfirm: () => {
        sendRef.current = null;
        deliveryAttemptRef.current = null;
        setDeliveryLocked(false);
        backgroundRunTokenRef.current += 1;
        sendRunTokenRef.current += 1;
        writeDraft(EMPTY_SESSION_CHANGES_DRAFT);
        setCommentStatuses(prev => (prev.size === 0 ? prev : new Map()));
        setReviewOpen(false);
      },
    });
  };

  const openComment = (line: SessionChangesReviewLine) => {
    if (openFile === null || capture === null || patchState?.status !== 'available') {
      return;
    }
    const patch = patchState.patch;
    let quoteLine: SessionChangesResolvedQuoteLine | undefined = line.quoteLine;
    if (quoteLine === undefined || quoteLine.patch !== patch) {
      let cached = patchLineIndexRef.current;
      if (cached === null || cached.patch !== patch) {
        cached = { patch, index: sessionChangesQuoteLineIndexFromPatch(patch) };
        patchLineIndexRef.current = cached;
      }
      const resolved = cached.index.get(sessionChangesReviewLineKey(line.side, line.lineNumber));
      quoteLine = resolved === undefined ? undefined : { patch, line: resolved };
    }
    const anchored = sessionChangesAnchorForLine({
      capture,
      path: openFile.path,
      patch,
      line: { side: line.side, lineNumber: line.lineNumber },
      ...(quoteLine === undefined ? {} : { quoteLine }),
    });
    if (!anchored.ok) {
      setCommentError(anchored.error);
      return;
    }
    setCommentError(undefined);
    const existing = commentsForFile.find(
      comment =>
        comment.anchor.range.side === anchored.anchor.range.side &&
        comment.anchor.range.startLine === anchored.anchor.range.startLine
    );
    setCommentTarget({ anchor: anchored.anchor, existingId: existing?.id });
  };

  const submitComment = (text: string) => {
    if (commentTarget === null) {
      return;
    }
    const trimmed = text.trim();
    // Editing re-anchors to the capture and line the reader is looking at now;
    // keeping the old anchor would pin the quote to a capture that has moved.
    const current = draftRef.current;
    const next =
      commentTarget.existingId === undefined
        ? addSessionChangesComment(current, {
            id: Crypto.randomUUID(),
            anchor: commentTarget.anchor,
            text: trimmed,
          })
        : addSessionChangesComment(
            {
              comments: current.comments.filter(comment => comment.id !== commentTarget.existingId),
            },
            { id: commentTarget.existingId, anchor: commentTarget.anchor, text: trimmed }
          );
    if (!next.ok) {
      setCommentError(next.error);
      return;
    }
    writeDraft(next.draft);
    setCommentTarget(null);
    setCommentError(undefined);
    setSent(false);
  };

  const cancelComment = () => {
    setCommentTarget(null);
    setCommentError(undefined);
  };

  const initialCommentText =
    commentTarget?.existingId === undefined
      ? ''
      : (draft.comments.find(comment => comment.id === commentTarget.existingId)?.text ?? '');
  const destinationPicker: SessionChangesReviewDestinationPicker | undefined = hasWorktreeReview
    ? {
        selected: selectedDestination,
        options: destinations,
        currentSessionId: sessionId,
        isLoading: destinationQuery.isPending && !destinationQuery.isError,
        isError: destinationQuery.isError,
        hasNextPage: destinationQuery.hasNextPage,
        isFetchingNextPage: destinationQuery.isFetchingNextPage,
        locked: deliveryLocked,
        onSelect: selectDestination,
        onRetry: () => {
          void destinationQuery.refetch();
        },
        onLoadMore: () => {
          void destinationQuery.fetchNextPage();
        },
      }
    : undefined;

  return {
    dialog,
    commentTarget,
    commentError,
    sendError,
    reviewOpen,
    sent,
    sending: sendMutation.isPending || sendingVerification,
    commentStatuses,
    reviewBlock,
    initialCommentText,
    destinationPicker,
    setReviewOpen,
    setSendError,
    resetCommentError: () => {
      setCommentError(undefined);
    },
    retryVerification,
    openComment,
    submitComment,
    cancelComment,
    sendReview,
    discardReview,
    removeComment: (id: string) => {
      writeDraft(removeSessionChangesComment(draftRef.current, id));
    },
  };
}
