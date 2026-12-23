/* eslint-disable max-lines -- The review hook owns draft, send, and background verification lifecycle in one place so generation and retry state stay coordinated. */
// The review a reader builds on a session's diff: the draft comments, the line
// comment being written, and the one message the whole draft is sent as.

import { useMutation } from '@tanstack/react-query';
import * as Crypto from 'expo-crypto';
import { useEffect, useRef, useState } from 'react';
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
  sessionChangesCommentsForVerification,
  type SessionChangesCommentVerification,
  type SessionChangesDraft,
  type SessionChangesFile,
  type SessionChangesFilePatch,
  type SessionChangesFileResult,
  sessionChangesReviewSend,
  type SessionChangesReviewSend,
  type SessionChangesSnapshot,
  verifySessionChangesComments,
} from '@/lib/session-changes-review';
import { trpcClient } from '@/lib/trpc';
import { generateMessageId } from '@kilocode/cloud-agent-sdk/message-id';
import {
  sameWorktreeReviewCapture,
  type WorktreeReviewAnchor,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';

type ReviewLine = { side: 'deletions' | 'additions'; lineNumber: number };

type CommentTarget = { anchor: WorktreeReviewAnchor; existingId: string | undefined };

type SessionChangesVerificationStatus = 'verifying' | 'unapplied' | 'unverified';

function verificationSignature(
  comment: WorktreeReviewComment,
  snapshot: SessionChangesSnapshot
): string {
  return JSON.stringify([
    comment.id,
    comment.anchor,
    snapshot.revision,
    snapshot.capturedAt,
    snapshot.comparison,
  ]);
}

export function useSessionChangesReview({
  draft,
  setDraft,
  cloudAgentSessionId,
  organizationId,
  mode,
  model,
  variant,
  openFile,
  patchState,
  capture,
  commentsForFile,
  snapshot,
  userId,
  worktreeId,
}: {
  draft: SessionChangesDraft;
  setDraft: (draft: SessionChangesDraft) => void;
  cloudAgentSessionId: string | null;
  organizationId: string | undefined;
  mode: string | undefined;
  model: string | undefined;
  variant: string | undefined;
  openFile: SessionChangesFile | null;
  patchState: SessionChangesFilePatch | null;
  capture: WorktreeReviewCapture | null;
  commentsForFile: WorktreeReviewComment[];
  snapshot: SessionChangesSnapshot | null;
  userId: string | undefined;
  worktreeId: string | null | undefined;
}) {
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();

  const [commentTarget, setCommentTarget] = useState<CommentTarget | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [commentError, setCommentError] = useState<string | undefined>(undefined);
  const [sendError, setSendError] = useState<string | undefined>(undefined);
  const [sent, setSent] = useState(false);
  const [verificationStatuses, setVerificationStatuses] = useState<
    ReadonlyMap<string, SessionChangesVerificationStatus>
  >(() => new Map());
  const [verificationRetryVersion, setVerificationRetryVersion] = useState(0);
  const sendRef = useRef<SessionChangesReviewSend | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const verificationGenerationRef = useRef(0);
  const verificationSettledRef = useRef(new Map<string, string>());
  const fetchVerificationFile = ({
    path,
    revision,
    scope,
  }: {
    path: string;
    revision: number;
    scope?: SessionChangesFile['scope'];
  }): Promise<SessionChangesFileResult> => {
    if (cloudAgentSessionId === null) {
      return Promise.reject(new Error('No Cloud Agent session'));
    }
    const input = {
      cloudAgentSessionId,
      path,
      expectedRevision: revision,
      ...(scope === undefined ? {} : { scope }),
    };
    return organizationId
      ? trpcClient.organizations.cloudAgentNext.getWorktreeFile.query({
          ...input,
          organizationId,
        })
      : trpcClient.cloudAgentNext.getWorktreeFile.query(input);
  };
  const pruneVerification = (comments: readonly WorktreeReviewComment[]) => {
    const liveIds = new Set(comments.map(comment => comment.id));
    for (const id of verificationSettledRef.current.keys()) {
      if (!liveIds.has(id)) {
        verificationSettledRef.current.delete(id);
      }
    }
    setVerificationStatuses(previous => {
      let next: Map<string, SessionChangesVerificationStatus> | null = null;
      for (const id of previous.keys()) {
        if (!liveIds.has(id)) {
          next ??= new Map(previous);
          next.delete(id);
        }
      }
      return next ?? previous;
    });
  };
  const applyVerificationStatuses = (
    updates: ReadonlyMap<string, SessionChangesVerificationStatus | null>
  ) => {
    if (updates.size === 0) {
      return;
    }
    setVerificationStatuses(previous => {
      const next = new Map(previous);
      for (const [id, status] of updates) {
        if (status === null) {
          next.delete(id);
        } else {
          next.set(id, status);
        }
      }
      return next;
    });
  };
  const clearVerification = (ids: Iterable<string>) => {
    const idSet = new Set<string>();
    for (const id of ids) {
      idSet.add(id);
      verificationSettledRef.current.delete(id);
    }
    if (idSet.size === 0) {
      return;
    }
    setVerificationStatuses(previous => {
      let next: Map<string, SessionChangesVerificationStatus> | null = null;
      for (const id of idSet) {
        if (previous.has(id)) {
          next ??= new Map(previous);
          next.delete(id);
        }
      }
      return next ?? previous;
    });
  };
  const applyRebasedComments = (rebasedById: ReadonlyMap<string, WorktreeReviewComment>) => {
    if (rebasedById.size === 0) {
      return draftRef.current;
    }
    const current = draftRef.current;
    const comments: WorktreeReviewComment[] = [];
    let changed = false;
    for (const comment of current.comments) {
      const rebased = rebasedById.get(comment.id);
      if (rebased === undefined || comment.anchor === rebased.anchor) {
        comments.push(comment);
      } else {
        changed = true;
        comments.push({ ...comment, anchor: rebased.anchor });
      }
    }
    if (!changed) {
      return current;
    }
    const next = { comments };
    draftRef.current = next;
    setDraft(next);
    return next;
  };

  const sendMutation = useMutation({
    mutationFn: (input: {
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
      const send = sessionChangesReviewSend(sendRef.current, input.prompt, generateMessageId);
      sendRef.current = send;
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

  const submitBuiltReview = (prompt: string) => {
    if (!mode || !model) {
      return;
    }
    setSendError(undefined);
    sendMutation.mutate(
      { prompt, mode, model, variant },
      {
        onSuccess: () => {
          sendRef.current = null;
          const empty = { comments: [] };
          draftRef.current = empty;
          setDraft(empty);
          setVerificationStatuses(new Map());
          verificationSettledRef.current.clear();
          setReviewOpen(false);
          setSent(true);
        },
        onError: error => {
          setSendError(error.message);
        },
      }
    );
  };

  const recordVerificationOutcome = ({
    dispatched,
    results,
    snapshotForResults,
  }: {
    dispatched: readonly WorktreeReviewComment[];
    results: readonly SessionChangesCommentVerification[];
    snapshotForResults: SessionChangesSnapshot;
  }) => {
    const statuses = new Map<string, SessionChangesVerificationStatus | null>();
    const rebasedById = new Map<string, WorktreeReviewComment>();
    let unapplied = false;
    let unverified = false;
    for (let index = 0; index < dispatched.length; index += 1) {
      const comment = dispatched[index];
      const result = results[index];
      if (comment !== undefined && result !== undefined) {
        if (result.status === 'applied') {
          const live = draftRef.current.comments.find(candidate => candidate.id === comment.id);
          if (
            live !== undefined &&
            live.anchor.path === comment.anchor.path &&
            sameWorktreeReviewCapture(live.anchor.capture, comment.anchor.capture)
          ) {
            rebasedById.set(comment.id, result.comment);
          }
          verificationSettledRef.current.delete(comment.id);
          statuses.set(comment.id, null);
        } else {
          verificationSettledRef.current.set(
            comment.id,
            verificationSignature(comment, snapshotForResults)
          );
          statuses.set(comment.id, result.status);
          if (result.status === 'unapplied') {
            unapplied = true;
          } else {
            unverified = true;
          }
        }
      }
    }
    applyVerificationStatuses(statuses);
    const nextDraft = applyRebasedComments(rebasedById);
    return {
      allApplied: !unapplied && !unverified,
      unapplied,
      unverified,
      draft: nextDraft,
    };
  };

  const sendReview = () => {
    if (!mode || !model) {
      return;
    }
    const currentDraft = draftRef.current;
    const currentSnapshot = snapshot;
    const pending = sessionChangesCommentsForVerification({
      draft: currentDraft,
      snapshot: currentSnapshot,
      userId,
      organizationId,
      cloudAgentSessionId,
      worktreeId,
    });
    if (currentSnapshot === null || pending.length === 0) {
      const built = buildSessionChangesReviewPrompt(currentDraft);
      if (!built.ok) {
        setSendError(built.error);
        return;
      }
      submitBuiltReview(built.prompt);
      return;
    }
    const generation = verificationGenerationRef.current + 1;
    verificationGenerationRef.current = generation;
    const statuses = new Map<string, SessionChangesVerificationStatus | null>();
    for (const comment of pending) {
      statuses.set(comment.id, 'verifying');
    }
    applyVerificationStatuses(statuses);
    void (async () => {
      let results: SessionChangesCommentVerification[] = pending.map(() => ({
        status: 'unverified',
      }));
      try {
        results = await verifySessionChangesComments({
          comments: pending,
          snapshot: currentSnapshot,
          userId,
          organizationId,
          cloudAgentSessionId,
          worktreeId,
          fetchFile: fetchVerificationFile,
        });
      } catch {
        results = pending.map(() => ({ status: 'unverified' }));
      }
      if (generation !== verificationGenerationRef.current) {
        return;
      }
      const outcome = recordVerificationOutcome({
        dispatched: pending,
        results,
        snapshotForResults: currentSnapshot,
      });
      if (!outcome.allApplied) {
        setSendError(
          t(
            outcome.unapplied
              ? 'agentChat.sessionChanges.unappliedSummary'
              : 'agentChat.sessionChanges.unverifiedSummary'
          )
        );
        return;
      }
      const built = buildSessionChangesReviewPrompt(outcome.draft);
      if (!built.ok) {
        setSendError(built.error);
        return;
      }
      submitBuiltReview(built.prompt);
    })();
  };

  const discardReview = () => {
    confirm({
      title: t('agentChat.sessionChanges.discardReviewTitle'),
      message: t('agentChat.sessionChanges.discardReviewMessage'),
      confirmLabel: t('common.discard'),
      onConfirm: () => {
        draftRef.current = { comments: [] };
        setDraft(EMPTY_SESSION_CHANGES_DRAFT);
        verificationGenerationRef.current += 1;
        setVerificationStatuses(new Map());
        verificationSettledRef.current.clear();
        setSendError(undefined);
        setReviewOpen(false);
      },
    });
  };

  useEffect(() => {
    pruneVerification(draftRef.current.comments);
    if (snapshot === null) {
      return undefined;
    }
    const candidates = sessionChangesCommentsForVerification({
      draft: draftRef.current,
      snapshot,
      userId,
      organizationId,
      cloudAgentSessionId,
      worktreeId,
    });
    const candidateIds = new Set(candidates.map(comment => comment.id));
    const settledCommentIds = draftRef.current.comments
      .filter(comment => !candidateIds.has(comment.id))
      .map(comment => comment.id);
    clearVerification(settledCommentIds);
    const active = candidates.filter(
      comment =>
        verificationSettledRef.current.get(comment.id) !== verificationSignature(comment, snapshot)
    );
    if (active.length === 0) {
      return undefined;
    }
    const generation = verificationGenerationRef.current + 1;
    verificationGenerationRef.current = generation;
    const activeStatuses = new Map<string, SessionChangesVerificationStatus | null>();
    for (const comment of active) {
      activeStatuses.set(comment.id, 'verifying');
    }
    applyVerificationStatuses(activeStatuses);
    const cancellation = { cancelled: false };
    void (async () => {
      let results: SessionChangesCommentVerification[] = active.map(() => ({
        status: 'unverified',
      }));
      try {
        results = await verifySessionChangesComments({
          comments: active,
          snapshot,
          userId,
          organizationId,
          cloudAgentSessionId,
          worktreeId,
          fetchFile: fetchVerificationFile,
        });
      } catch {
        results = active.map(() => ({ status: 'unverified' }));
      }
      if (cancellation.cancelled || generation !== verificationGenerationRef.current) {
        return;
      }
      recordVerificationOutcome({
        dispatched: active,
        results,
        snapshotForResults: snapshot,
      });
    })();
    return () => {
      cancellation.cancelled = true;
      if (generation === verificationGenerationRef.current) {
        verificationGenerationRef.current += 1;
      }
    };
    // `pruneVerification`, `fetchVerificationFile`, and the outcome applier close
    // over the current identity and snapshot; rerun when those inputs change.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the listed inputs are the identity and snapshot the callbacks close over
  }, [
    draft.comments,
    snapshot,
    userId,
    organizationId,
    cloudAgentSessionId,
    worktreeId,
    verificationRetryVersion,
  ]);

  const openComment = (line: ReviewLine) => {
    if (openFile === null || capture === null || patchState?.status !== 'available') {
      return;
    }
    const anchored = sessionChangesAnchorForLine({
      capture,
      path: openFile.path,
      patch: patchState.patch,
      line,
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
    const currentDraft = draftRef.current;
    // Editing re-anchors to the capture and line the reader is looking at now;
    // keeping the old anchor would pin the quote to a capture that has moved.
    const next =
      commentTarget.existingId === undefined
        ? addSessionChangesComment(currentDraft, {
            id: Crypto.randomUUID(),
            anchor: commentTarget.anchor,
            text: trimmed,
          })
        : addSessionChangesComment(
            {
              comments: currentDraft.comments.filter(
                comment => comment.id !== commentTarget.existingId
              ),
            },
            { id: commentTarget.existingId, anchor: commentTarget.anchor, text: trimmed }
          );
    if (!next.ok) {
      setCommentError(next.error);
      return;
    }
    draftRef.current = next.draft;
    setDraft(next.draft);
    if (commentTarget.existingId !== undefined) {
      clearVerification([commentTarget.existingId]);
      verificationGenerationRef.current += 1;
    }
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

  const activeCommentIds = new Set(draft.comments.map(comment => comment.id));
  const verifyingCommentIds = new Set(
    [...verificationStatuses]
      .filter(([id, status]) => activeCommentIds.has(id) && status === 'verifying')
      .map(([id]) => id)
  );
  const unappliedCommentIds = new Set(
    [...verificationStatuses]
      .filter(([id, status]) => activeCommentIds.has(id) && status === 'unapplied')
      .map(([id]) => id)
  );
  const unverifiedCommentIds = new Set(
    [...verificationStatuses]
      .filter(([id, status]) => activeCommentIds.has(id) && status === 'unverified')
      .map(([id]) => id)
  );
  const retryVerification = () => {
    for (const id of unverifiedCommentIds) {
      verificationSettledRef.current.delete(id);
    }
    setVerificationRetryVersion(version => version + 1);
  };

  return {
    dialog,
    commentTarget,
    commentError,
    sendError,
    reviewOpen,
    sent,
    sending: sendMutation.isPending,
    reviewBlock,
    initialCommentText,
    setReviewOpen,
    setSendError,
    resetCommentError: () => {
      setCommentError(undefined);
    },
    openComment,
    submitComment,
    cancelComment,
    sendReview,
    discardReview,
    removeComment: (id: string) => {
      const next = removeSessionChangesComment(draftRef.current, id);
      draftRef.current = next;
      verificationSettledRef.current.delete(id);
      applyVerificationStatuses(new Map([[id, null]]));
      setDraft(next);
    },
    verifyingCommentIds,
    unappliedCommentIds,
    unverifiedCommentIds,
    retryVerification,
  };
}
