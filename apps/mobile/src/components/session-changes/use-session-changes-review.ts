/* eslint-disable max-lines -- review draft, background comment verification, retry and send share one attempt state machine. */
// The review a reader builds on a session's diff: the draft comments, the line
// comment being written, and the one message the whole draft is sent as.

import { useMutation } from '@tanstack/react-query';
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
  type SessionChangesDraft,
  type SessionChangesFile,
  type SessionChangesFilePatch,
  sessionChangesQuoteLineIndexFromPatch,
  type SessionChangesResolvedQuoteLine,
  type SessionChangesReviewLine,
  type SessionChangesReviewSend,
  sessionChangesReviewSend,
  type SessionChangesSnapshot,
  sessionChangesStaleCommentIds,
  verifySessionChangesComments,
} from '@/lib/session-changes-review';
import { trpcClient } from '@/lib/trpc';
import { generateMessageId } from '@kilocode/cloud-agent-sdk/message-id';
import {
  sameWorktreeReviewCapture,
  type WorktreeReviewAnchor,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
  type WorktreeReviewQuoteLine,
} from '@kilocode/app-shared/worktree-review';

type CommentTarget = { anchor: WorktreeReviewAnchor; existingId: string | undefined };

export function useSessionChangesReview({
  draft,
  setDraft,
  snapshot,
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
  /**
   * Applies a draft edit. The persisted draft controller resolves `false` when
   * an empty draft could not be cleared; a synchronous setter (React state in
   * tests) is treated as applied.
   */
  setDraft:
    | ((draft: SessionChangesDraft) => Promise<boolean>)
    | ((draft: SessionChangesDraft) => void);
  snapshot: SessionChangesSnapshot | null;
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
  const writeDraft = useCallback(async (nextDraft: SessionChangesDraft): Promise<boolean> => {
    const previous = draftRef.current;
    draftRef.current = nextDraft;
    const result = setDraftRef.current(nextDraft);
    if (result === undefined) {
      return true;
    }
    const cleared = await result;
    if (!cleared) {
      draftRef.current = previous;
    }
    return cleared;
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
  const mountedRef = useRef(true);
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
        void writeDraft(nextDraft);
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

  const clearReviewDraft = async (onCleared: () => void): Promise<void> => {
    const cleared = await writeDraft(EMPTY_SESSION_CHANGES_DRAFT);
    if (!cleared) {
      setSendError(t('agentChat.newSession.discardFailed'));
      return;
    }
    onCleared();
  };

  const sendMutation = useMutation({
    mutationFn: async (input: {
      prompt: string;
      mode: string;
      model: string;
      variant: string | undefined;
    }) => {
      if (cloudAgentSessionId === null) {
        throw new Error('No Cloud Agent session');
      }
      // One id per draft content: a retry after an ambiguous failure reuses it
      // so the worker cannot start a second turn; a changed draft mints a new one.
      const send = sessionChangesReviewSend(
        sendRef.current ?? draftRef.current.pendingSend ?? null,
        input.prompt,
        generateMessageId
      );
      sendRef.current = send;
      // Persist the send identity with the draft so a retry after navigation
      // or a restart reuses the same worker idempotency key.
      await writeDraft({ ...draftRef.current, pendingSend: send });
      const body = {
        cloudAgentSessionId,
        messageId: send.messageId,
        payload: {
          type: 'prompt' as const,
          prompt: input.prompt,
          mode: normalizeAgentMode(input.mode),
          model: input.model,
          ...(input.variant ? { variant: input.variant } : {}),
        },
      };
      if (organizationId) {
        return trpcClient.organizations.cloudAgentNext.sendMessage.mutate({
          ...body,
          organizationId,
        });
      }
      return trpcClient.cloudAgentNext.sendMessage.mutate(body);
    },
  });

  const reviewBlock = getSessionChangesReviewBlock({
    cloudAgentSessionId,
    mode,
    model,
  });

  const sendReview = async () => {
    if (!mode || !model || sendMutation.isPending || sendingVerification) {
      return;
    }
    const context = contextRef.current;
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
    const built = buildSessionChangesReviewPrompt(draftRef.current);
    if (!built.ok) {
      setSendError(built.error);
      return;
    }
    setSendError(undefined);
    sendMutation.mutate(
      { prompt: built.prompt, mode, model, variant },
      {
        onSuccess: () => {
          sendRef.current = null;
          void clearReviewDraft(() => {
            backgroundRunTokenRef.current += 1;
            sendRunTokenRef.current += 1;
            setCommentStatuses(prev => (prev.size === 0 ? prev : new Map()));
            setReviewOpen(false);
            setSent(true);
          });
        },
        onError: error => {
          setSendError(error.message);
        },
      }
    );
  };

  const discardReview = () => {
    confirm({
      title: t('agentChat.sessionChanges.discardReviewTitle'),
      message: t('agentChat.sessionChanges.discardReviewMessage'),
      confirmLabel: t('common.discard'),
      onConfirm: () => {
        backgroundRunTokenRef.current += 1;
        sendRunTokenRef.current += 1;
        void clearReviewDraft(() => {
          setCommentStatuses(prev => (prev.size === 0 ? prev : new Map()));
          setReviewOpen(false);
        });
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
      const resolved = cached.index.get(`${line.side}:${line.lineNumber}`);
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
              ...current,
              comments: current.comments.filter(comment => comment.id !== commentTarget.existingId),
            },
            { id: commentTarget.existingId, anchor: commentTarget.anchor, text: trimmed }
          );
    if (!next.ok) {
      setCommentError(next.error);
      return;
    }
    void writeDraft(next.draft);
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
      void (async () => {
        const cleared = await writeDraft(removeSessionChangesComment(draftRef.current, id));
        if (!cleared) {
          setSendError(t('agentChat.newSession.discardFailed'));
        }
      })();
    },
  };
}
