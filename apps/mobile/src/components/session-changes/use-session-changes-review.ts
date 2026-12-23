/* eslint-disable max-lines -- the review draft, send flow, and background verification state machine share one hook */
// The review a reader builds on a session's diff: the draft comments, the line
// comment being written, and the one message the whole draft is sent as.

import { useMutation } from '@tanstack/react-query';
import * as Crypto from 'expo-crypto';
import { type Dispatch, type SetStateAction, useEffect, useMemo, useRef, useState } from 'react';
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
  type SessionChangesDraft,
  type SessionChangesFile,
  type SessionChangesFilePatch,
  type SessionChangesReviewSend,
  sessionChangesReviewSend,
  type SessionChangesReviewVerificationState,
  type SessionChangesSnapshot,
  verifySessionChangesReviewComments,
} from '@/lib/session-changes-review';
import { trpcClient } from '@/lib/trpc';
import { generateMessageId } from '@kilocode/cloud-agent-sdk/message-id';
import {
  type WorktreeReviewAnchor,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';

type ReviewLine = { side: 'deletions' | 'additions'; lineNumber: number };

type CommentTarget = { anchor: WorktreeReviewAnchor; existingId: string | undefined };

type VerificationRecord = {
  signature: string;
  status: 'applied' | 'unapplied' | 'unverified';
};

function verificationCommentSignature(comment: WorktreeReviewComment, contextKey: string): string {
  const { anchor } = comment;
  return JSON.stringify([
    contextKey,
    comment.id,
    anchor.path,
    anchor.capture.revision,
    anchor.capture.capturedAt,
    anchor.capture.scope ?? null,
    anchor.capture.comparison.baseRef,
    anchor.capture.comparison.mergeBase,
    anchor.capture.comparison.head,
    anchor.capture.comparison.baseRefFallback ?? null,
    anchor.range.side,
    anchor.range.startLine,
    anchor.range.endLine,
    anchor.quote.source,
    anchor.quote.lines,
  ]);
}

function sameCommentIdSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const id of left) {
    if (!right.has(id)) {
      return false;
    }
  }
  return true;
}

export function useSessionChangesReview({
  draft,
  setDraft,
  cloudAgentSessionId,
  organizationId,
  userId,
  worktreeId,
  snapshot,
  mode,
  model,
  variant,
  openFile,
  patchState,
  capture,
  commentsForFile,
  staleCommentIds,
}: {
  draft: SessionChangesDraft;
  setDraft: Dispatch<SetStateAction<SessionChangesDraft>>;
  cloudAgentSessionId: string | null;
  organizationId: string | undefined;
  userId: string | undefined;
  worktreeId: string | null | undefined;
  snapshot: SessionChangesSnapshot | null;
  mode: string | undefined;
  model: string | undefined;
  variant: string | undefined;
  openFile: SessionChangesFile | null;
  patchState: SessionChangesFilePatch | null;
  capture: WorktreeReviewCapture | null;
  commentsForFile: WorktreeReviewComment[];
  staleCommentIds: ReadonlySet<string>;
}) {
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();

  const [commentTarget, setCommentTarget] = useState<CommentTarget | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [commentError, setCommentError] = useState<string | undefined>(undefined);
  const [sendError, setSendError] = useState<string | undefined>(undefined);
  const [sent, setSent] = useState(false);
  const [verification, setVerification] = useState<SessionChangesReviewVerificationState>({
    status: 'idle',
  });
  const [verificationAttempt, setVerificationAttempt] = useState(0);
  const sendRef = useRef<SessionChangesReviewSend | null>(null);
  const verificationRecordsRef = useRef(new Map<string, VerificationRecord>());
  const verificationContextRef = useRef<string | null>(null);
  const staleComments = useMemo(
    () => draft.comments.filter(comment => staleCommentIds.has(comment.id)),
    [draft.comments, staleCommentIds]
  );
  const staleCommentsRef = useRef(staleComments);
  staleCommentsRef.current = staleComments;
  const snapshotKey = useMemo(
    () =>
      snapshot === null
        ? null
        : JSON.stringify({
            revision: snapshot.revision,
            capturedAt: snapshot.capturedAt,
            comparison: snapshot.comparison,
            truncated: snapshot.truncated,
            files: snapshot.files.map(file => ({
              path: file.path,
              scope: file.scope ?? null,
              revision: file.revision,
            })),
          }),
    [snapshot]
  );
  const verificationContextKey = useMemo(
    () =>
      JSON.stringify([
        cloudAgentSessionId,
        organizationId ?? null,
        userId ?? null,
        worktreeId ?? null,
        snapshotKey,
        verificationAttempt,
      ]),
    [cloudAgentSessionId, organizationId, userId, worktreeId, snapshotKey, verificationAttempt]
  );
  const staleSignatureKey = useMemo(
    () =>
      staleComments
        .map(comment => verificationCommentSignature(comment, verificationContextKey))
        .join('\n'),
    [staleComments, verificationContextKey]
  );

  useEffect(() => {
    const cancellation = { current: false };
    const cleanup = () => {
      cancellation.current = true;
    };
    const records = verificationRecordsRef.current;
    if (verificationContextRef.current !== verificationContextKey) {
      verificationContextRef.current = verificationContextKey;
      records.clear();
    }
    const comments = staleCommentsRef.current;
    const liveSignatures = new Map<string, { comment: WorktreeReviewComment; signature: string }>();
    for (const comment of comments) {
      liveSignatures.set(comment.id, {
        comment,
        signature: verificationCommentSignature(comment, verificationContextKey),
      });
    }
    if (
      [...liveSignatures.values()].map(entry => entry.signature).join('\n') !== staleSignatureKey
    ) {
      return cleanup;
    }
    for (const [id, record] of records) {
      const live = liveSignatures.get(id);
      if (live === undefined || live.signature !== record.signature) {
        records.delete(id);
      }
    }
    if (comments.length === 0) {
      setVerification(previous => (previous.status === 'idle' ? previous : { status: 'idle' }));
      return cleanup;
    }
    const pending: { comment: WorktreeReviewComment; signature: string }[] = [];
    for (const live of liveSignatures.values()) {
      if (!records.has(live.comment.id)) {
        pending.push(live);
      }
    }
    if (pending.length === 0) {
      const unappliedCommentIds = new Set<string>();
      let hasUnverified = false;
      for (const live of liveSignatures.values()) {
        const record = records.get(live.comment.id);
        if (record?.status === 'unapplied') {
          unappliedCommentIds.add(live.comment.id);
        } else if (record?.status === 'unverified') {
          hasUnverified = true;
        }
      }
      setVerification(previous => {
        if (hasUnverified) {
          if (
            previous.status === 'unverified' &&
            sameCommentIdSet(previous.unappliedCommentIds, unappliedCommentIds)
          ) {
            return previous;
          }
          return { status: 'unverified', unappliedCommentIds };
        }
        if (
          previous.status === 'verified' &&
          sameCommentIdSet(previous.unappliedCommentIds, unappliedCommentIds)
        ) {
          return previous;
        }
        return { status: 'verified', unappliedCommentIds };
      });
      return cleanup;
    }
    setVerification({
      status: 'verifying',
      commentIds: pending.map(entry => entry.comment.id),
    });
    if (snapshot === null || cloudAgentSessionId === null || userId === undefined) {
      for (const entry of pending) {
        records.set(entry.comment.id, { signature: entry.signature, status: 'unverified' });
      }
      setVerification({ status: 'unverified', unappliedCommentIds: new Set<string>() });
      return cleanup;
    }
    const fetchFile = (input: {
      path: string;
      revision: number;
      scope?: SessionChangesFile['scope'];
    }) =>
      organizationId
        ? trpcClient.organizations.cloudAgentNext.getWorktreeFile.query({
            cloudAgentSessionId,
            organizationId,
            path: input.path,
            expectedRevision: input.revision,
            ...(input.scope === undefined ? {} : { scope: input.scope }),
          })
        : trpcClient.cloudAgentNext.getWorktreeFile.query({
            cloudAgentSessionId,
            path: input.path,
            expectedRevision: input.revision,
            ...(input.scope === undefined ? {} : { scope: input.scope }),
          });
    void (async () => {
      try {
        const results = await verifySessionChangesReviewComments({
          comments: pending.map(entry => entry.comment),
          snapshot,
          userId,
          organizationId,
          cloudAgentSessionId,
          worktreeId,
          fetchFile,
        });
        if (cancellation.current) {
          return;
        }
        const applied: {
          id: string;
          signature: string;
          comment: WorktreeReviewComment;
        }[] = [];
        for (let index = 0; index < pending.length; index += 1) {
          const entry = pending[index];
          const result = results[index];
          if (entry !== undefined && result !== undefined) {
            records.set(entry.comment.id, {
              signature: entry.signature,
              status: result.status,
            });
            if (result.status === 'applied' && result.comment !== entry.comment) {
              applied.push({
                id: entry.comment.id,
                signature: entry.signature,
                comment: result.comment,
              });
            }
          }
        }
        if (applied.length > 0) {
          setDraft(current => {
            const state = { changed: false };
            const nextComments = current.comments.map(comment => {
              const update = applied.find(item => item.id === comment.id);
              if (update === undefined) {
                return comment;
              }
              if (
                verificationCommentSignature(comment, verificationContextKey) !== update.signature
              ) {
                return comment;
              }
              state.changed = true;
              return { ...comment, anchor: update.comment.anchor };
            });
            return state.changed ? { comments: nextComments } : current;
          });
        }
        const unappliedCommentIds = new Set<string>();
        let hasUnverified = false;
        for (const live of liveSignatures.values()) {
          const record = records.get(live.comment.id);
          if (record?.status === 'unapplied') {
            unappliedCommentIds.add(live.comment.id);
          } else if (record?.status === 'unverified') {
            hasUnverified = true;
          }
        }
        setVerification(
          hasUnverified
            ? { status: 'unverified', unappliedCommentIds }
            : { status: 'verified', unappliedCommentIds }
        );
      } catch {
        if (cancellation.current) {
          return;
        }
        for (const entry of pending) {
          records.set(entry.comment.id, { signature: entry.signature, status: 'unverified' });
        }
        setVerification({ status: 'unverified', unappliedCommentIds: new Set<string>() });
      }
    })();
    return cleanup;
  }, [
    verificationContextKey,
    staleSignatureKey,
    snapshot,
    cloudAgentSessionId,
    organizationId,
    userId,
    worktreeId,
    setDraft,
  ]);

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

  const sendReview = () => {
    if (!mode || !model) {
      return;
    }
    // The capture moved after these comments were written, so their quotes and
    // line numbers can no longer be presented to the agent as current.
    if (staleCommentIds.size > 0) {
      setSendError(t('agentChat.sessionChanges.staleFile'));
      return;
    }
    const built = buildSessionChangesReviewPrompt(draft);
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
          setDraft(EMPTY_SESSION_CHANGES_DRAFT);
          setReviewOpen(false);
          setSent(true);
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
        setDraft(EMPTY_SESSION_CHANGES_DRAFT);
        setReviewOpen(false);
      },
    });
  };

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
    // Editing re-anchors to the capture and line the reader is looking at now;
    // keeping the old anchor would pin the quote to a capture that has moved.
    const next =
      commentTarget.existingId === undefined
        ? addSessionChangesComment(draft, {
            id: Crypto.randomUUID(),
            anchor: commentTarget.anchor,
            text: trimmed,
          })
        : addSessionChangesComment(
            { comments: draft.comments.filter(comment => comment.id !== commentTarget.existingId) },
            { id: commentTarget.existingId, anchor: commentTarget.anchor, text: trimmed }
          );
    if (!next.ok) {
      setCommentError(next.error);
      return;
    }
    setDraft(next.draft);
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

  const retryVerification = () => {
    setVerificationAttempt(attempt => attempt + 1);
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
    verification,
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
    retryVerification,
    removeComment: (id: string) => {
      setDraft(removeSessionChangesComment(draft, id));
    },
  };
}
