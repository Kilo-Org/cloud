/* eslint-disable max-lines -- The changes screen composes the capture, file, review, and comment surfaces.
 * The route scope props add a small wrapper around the content component. */
// A session's changes, read from the session's saved worktree capture: the
// changed-file list, one file's patch, and a review the reader builds by
// commenting on diff lines and sends to the agent as one message. The capture
// refreshes on demand, so the screen is no longer frozen at the moment it
// opened. A session with no Cloud Agent (a remote or finished CLI session) has
// no capture to refresh and keeps the read-only session diff.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { QueryError } from '@/components/query-error';
import { type HeaderEyebrow, ScreenHeader } from '@/components/screen-header';
import { SessionChangesBody } from '@/components/session-changes/session-changes-body';
import { SessionChangesCommentDialog } from '@/components/session-changes/session-changes-comment-dialog';
import { SessionChangesReviewSheet } from '@/components/session-changes/session-changes-review-sheet';
import { useSessionChangesData } from '@/components/session-changes/use-session-changes-data';
import { useSessionChangesFile } from '@/components/session-changes/use-session-changes-file';
import { useSessionChangesReview } from '@/components/session-changes/use-session-changes-review';
import { Button } from '@/components/ui/button';
import { eyebrowHeaderProps } from '@/components/ui/eyebrow-placeholder';
import { IconButton } from '@/components/ui/icon-button';
import { RefreshCw } from '@/components/ui/icons';
import { ScreenFooter } from '@/components/ui/screen-footer';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { formatDate } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { clearDraft, saveDraft, sessionChangesReviewDraftKey } from '@/lib/persist/drafts';
import { parseTimestamp } from '@/lib/utils';
import { useDraftFlushOnBackground } from '@/lib/persist/use-draft-flush';
import { useFencedDraftLoad } from '@/lib/persist/use-draft-load';
import { getSessionChangesComparisonMeta } from '@/lib/session-changes';
import {
  EMPTY_SESSION_CHANGES_DRAFT,
  isSessionChangesDraftForScope,
  type SessionChangesDraft,
  type SessionChangesFile,
  sessionChangesReviewDraftScope,
  sessionChangesReviewWorkspaceScope,
} from '@/lib/session-changes-review';

export function SessionChangesScreen({
  sessionId,
  cloudAgentSessionId,
  organizationId,
}: Readonly<{
  sessionId: string;
  cloudAgentSessionId?: string | null;
  organizationId?: string;
}>) {
  return (
    <SessionChangesScreenContent
      key={sessionId}
      sessionId={sessionId}
      initialCloudAgentSessionId={cloudAgentSessionId}
      initialOrganizationId={organizationId}
    />
  );
}

function SessionChangesScreenContent({
  sessionId,
  initialCloudAgentSessionId,
  initialOrganizationId,
}: Readonly<{
  sessionId: string;
  initialCloudAgentSessionId?: string | null;
  initialOrganizationId?: string;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();

  const data = useSessionChangesData(sessionId, {
    initialCloudAgentSessionId,
    initialOrganizationId,
  });
  const [openFile, setOpenFile] = useState<SessionChangesFile | null>(null);

  // The review draft lives in the encrypted account draft store once the
  // session's account and workspace resolve, scoped to the Cloud Agent session
  // so sessions sharing a worktree never share a draft. Edits made while the
  // stored draft is still loading are kept and persisted; an older stored draft
  // never overwrites them.
  const draftUserId = data.cloudSession?.userId;
  const workspaceScope =
    data.cloudAgentSessionId === null
      ? undefined
      : sessionChangesReviewWorkspaceScope({
          cloudAgentSessionId: data.cloudAgentSessionId,
          worktreeId: data.cloudSession?.worktreeId,
        });
  const draftScope =
    data.cloudAgentSessionId === null
      ? undefined
      : sessionChangesReviewDraftScope({
          cloudAgentSessionId: data.cloudAgentSessionId,
          worktreeId: data.cloudSession?.worktreeId,
        });
  const reviewDraftKey =
    draftScope === undefined
      ? undefined
      : sessionChangesReviewDraftKey(data.organizationId, draftScope);
  const draftOwnerId = reviewDraftKey === undefined ? undefined : draftUserId;
  const validateDraft = useCallback(
    (value: unknown): value is SessionChangesDraft =>
      draftUserId !== undefined &&
      workspaceScope !== undefined &&
      data.cloudAgentSessionId !== null &&
      isSessionChangesDraftForScope(value, {
        userId: draftUserId,
        organizationId: data.organizationId,
        workspaceScope,
        cloudAgentSessionId: data.cloudAgentSessionId,
      }),
    [draftUserId, workspaceScope, data.cloudAgentSessionId, data.organizationId]
  );
  const reviewDraftLoad = useFencedDraftLoad<SessionChangesDraft>({
    userId: draftOwnerId,
    isIdentityLoading: data.sessionQuery.isPending,
    entityKey: reviewDraftKey ?? '',
    validate: validateDraft,
  });
  useDraftFlushOnBackground(draftOwnerId, reviewDraftKey, true);

  const [draft, setDraftState] = useState<SessionChangesDraft>(EMPTY_SESSION_CHANGES_DRAFT);
  const draftIdentity =
    draftOwnerId === undefined || reviewDraftKey === undefined
      ? null
      : `${draftOwnerId}\u0000${reviewDraftKey}`;
  // Drafts edited in this mount, keyed by identity: returning to an identity
  // after another resolves must restore its local edit instead of skipping
  // hydration or showing the other identity's comments.
  const localDraftsRef = useRef(new Map<string, SessionChangesDraft>());
  const displayedDraftIdentityRef = useRef<string | null>(null);
  const hydratedDraftIdentityRef = useRef<string | null>(null);
  const clearReviewDraft = useCallback(
    async (userId: string, entityKey: string, identity: string) => {
      const superseded = () => {
        const local = localDraftsRef.current.get(identity);
        return local !== undefined && local.comments.length > 0;
      };
      const firstClear = await clearDraft(userId, entityKey);
      if (firstClear || superseded()) {
        return;
      }
      const secondClear = await clearDraft(userId, entityKey);
      if (secondClear || superseded()) {
        return;
      }
      // Removal still failed: replace the stored review with an empty draft so
      // a sent or discarded review cannot hydrate again on the next visit.
      saveDraft(userId, entityKey, EMPTY_SESSION_CHANGES_DRAFT);
    },
    []
  );
  const setDraft = useCallback(
    (nextDraft: SessionChangesDraft) => {
      if (draftOwnerId !== undefined && reviewDraftKey !== undefined) {
        const identity = `${draftOwnerId}\u0000${reviewDraftKey}`;
        localDraftsRef.current.set(identity, nextDraft);
        if (nextDraft.comments.length === 0) {
          void clearReviewDraft(draftOwnerId, reviewDraftKey, identity);
        } else {
          saveDraft(draftOwnerId, reviewDraftKey, nextDraft);
        }
      }
      setDraftState(nextDraft);
    },
    [draftOwnerId, reviewDraftKey, clearReviewDraft]
  );
  useEffect(() => {
    if (draftIdentity === null) {
      if (displayedDraftIdentityRef.current !== null) {
        displayedDraftIdentityRef.current = null;
        hydratedDraftIdentityRef.current = null;
        setDraftState(EMPTY_SESSION_CHANGES_DRAFT);
      }
      return;
    }
    const localDraft = localDraftsRef.current.get(draftIdentity);
    if (!reviewDraftLoad.settled) {
      if (displayedDraftIdentityRef.current !== draftIdentity) {
        displayedDraftIdentityRef.current = draftIdentity;
        hydratedDraftIdentityRef.current = null;
        setDraftState(localDraft ?? EMPTY_SESSION_CHANGES_DRAFT);
      }
      return;
    }
    if (hydratedDraftIdentityRef.current === draftIdentity) {
      return;
    }
    hydratedDraftIdentityRef.current = draftIdentity;
    displayedDraftIdentityRef.current = draftIdentity;
    setDraftState(localDraft ?? reviewDraftLoad.value ?? EMPTY_SESSION_CHANGES_DRAFT);
  }, [draftIdentity, reviewDraftLoad.settled, reviewDraftLoad.value]);

  const file = useSessionChangesFile({
    openFile,
    snapshot: data.snapshot,
    changesKey: data.changesKey,
    cloudAgentSessionId: data.cloudAgentSessionId,
    organizationId: data.organizationId,
    userId: data.cloudSession?.userId,
    worktreeId: data.cloudSession?.worktreeId,
    draft,
  });
  const review = useSessionChangesReview({
    draft,
    setDraft,
    snapshot: data.snapshot,
    cloudAgentSessionId: data.cloudAgentSessionId,
    organizationId: data.organizationId,
    userId: data.cloudSession?.userId,
    worktreeId: data.cloudSession?.worktreeId,
    mode: data.cloudSession?.mode,
    model: data.cloudSession?.model,
    variant: data.cloudSession?.variant,
    openFile,
    patchState: file.patchState,
    capture: file.capture,
    commentsForFile: file.commentsForFile,
  });

  const {
    sessionQuery,
    personalDiffAvailable,
    cloudAgentSessionId,
    readOnly,
    changesQuery,
    snapshot,
    legacyDiffQuery,
    legacyFiles,
    legacyReauthorizationRequired,
    reauthorizing,
    reauthorizeError,
    reauthorize,
    feedback,
    failure,
    refresh,
  } = data;
  const sessionPending = sessionQuery.isPending;
  const sessionFailed = sessionQuery.isError;
  const refreshing = feedback.status === 'pending';
  const {
    dialog,
    commentTarget,
    commentError,
    sendError,
    reviewOpen,
    sent,
    sending,
    commentStatuses,
    reviewBlock,
    initialCommentText,
    setReviewOpen,
    setSendError,
    resetCommentError,
    retryVerification,
    openComment,
    submitComment,
    cancelComment,
    sendReview,
    discardReview,
    removeComment,
  } = review;

  let commentsDisabledReason: string | undefined = undefined;
  if (cloudAgentSessionId === null) {
    commentsDisabledReason = t('agentChat.sessionChanges.readOnlyReason');
  } else if (file.capture === null) {
    commentsDisabledReason = t('agentChat.sessionChanges.noCaptureReason');
  }

  const diffHasCapture = legacyDiffQuery.isSuccess && legacyDiffQuery.data.kind !== 'unavailable';
  const asOf = useMemo(() => {
    if (snapshot !== null) {
      return t('agentChat.sessionChanges.asOf', {
        time: formatDate(parseTimestamp(snapshot.capturedAt), i18n.language, {
          timeStyle: 'short',
        }),
      });
    }
    if (diffHasCapture) {
      return t('agentChat.sessionChanges.asOf', {
        time: formatDate(new Date(legacyDiffQuery.dataUpdatedAt), i18n.language, {
          timeStyle: 'short',
        }),
      });
    }
    return undefined;
  }, [snapshot, diffHasCapture, legacyDiffQuery.dataUpdatedAt, t]);

  // The eyebrow is the capture time above the title. Its line is reserved while
  // a read is pending — with the placeholder bar, because the time is on its way
  // — and after a read fails, where the same line stays blank so the title keeps
  // its place without pulsing. It is dropped only when a read settled
  // successfully without a capture time: the title then centres alone instead of
  // keeping a line no label fills.
  const captureReadPending =
    cloudAgentSessionId === null ? readOnly && legacyDiffQuery.isPending : changesQuery.isPending;
  const captureReadFailed =
    cloudAgentSessionId === null ? readOnly && legacyDiffQuery.isError : changesQuery.isError;
  let eyebrow: HeaderEyebrow = { kind: 'none' };
  if (asOf !== undefined) {
    eyebrow = { kind: 'ready', text: asOf };
  } else if (sessionPending || captureReadPending) {
    eyebrow = { kind: 'loading' };
  } else if (sessionFailed || captureReadFailed) {
    eyebrow = { kind: 'held' };
  }
  const eyebrowProps = eyebrowHeaderProps(eyebrow);
  const comparisonMeta = useMemo(() => getSessionChangesComparisonMeta(snapshot), [snapshot]);

  return (
    <View className="flex-1 bg-background" testID="session-changes-screen">
      <ScreenHeader
        title={openFile === null ? t('common.changes') : openFile.path}
        {...eyebrowProps}
        titleNumberOfLines={1}
        onBack={
          openFile === null
            ? undefined
            : () => {
                setOpenFile(null);
                cancelComment();
              }
        }
        headerRight={
          cloudAgentSessionId === null ? undefined : (
            <IconButton
              onPress={refresh}
              accessibilityLabel={t('common.refresh')}
              disabled={refreshing}
              testID="session-changes-refresh-button"
            >
              <RefreshCw size={18} color={colors.foreground} />
            </IconButton>
          )
        }
      />
      {failure === null ? null : (
        <Pressable
          onPress={refresh}
          accessibilityRole="button"
          accessibilityLabel={t('common.couldNotRefresh')}
          className="border-b border-hair-soft bg-warn-tile-bg px-4 py-2"
          testID="session-changes-refresh-error"
        >
          <Text className="text-xs text-warn">{failure.message}</Text>
        </Pressable>
      )}
      {sent ? (
        <View className="border-b border-hair-soft bg-secondary px-4 py-2">
          <Text variant="muted" className="text-xs" testID="session-changes-review-sent">
            {t('agentChat.sessionChanges.reviewSent')}
          </Text>
        </View>
      ) : null}
      {commentError === undefined ? null : (
        <View className="border-b border-hair-soft bg-danger-tile-bg px-4 py-2">
          <Text className="text-xs text-destructive">{commentError}</Text>
        </View>
      )}
      <View className="flex-1">
        {data.cloudSessionQuery.isError ? (
          <QueryError
            variant="server"
            onRetry={() => {
              void data.cloudSessionQuery.refetch();
            }}
          />
        ) : (
          <SessionChangesBody
            sessionPending={sessionPending}
            sessionFailed={sessionFailed}
            onRetrySession={() => {
              void sessionQuery.refetch();
            }}
            readOnly={readOnly}
            legacyFiles={legacyFiles}
            legacyTooLarge={legacyDiffQuery.data?.kind === 'too_large'}
            legacyUnavailable={
              personalDiffAvailable && legacyDiffQuery.data?.kind === 'unavailable'
            }
            legacyPending={legacyDiffQuery.isPending}
            legacyFailed={legacyDiffQuery.isError && !legacyReauthorizationRequired}
            legacyReauthorizationRequired={legacyReauthorizationRequired}
            reauthorizing={reauthorizing}
            reauthorizeError={reauthorizeError}
            onReauthorize={reauthorize}
            onRetryLegacy={() => {
              void legacyDiffQuery.refetch();
            }}
            changesPending={changesQuery.isPending}
            changesFailed={changesQuery.isError}
            onRetryChanges={() => {
              void changesQuery.refetch();
            }}
            files={snapshot?.files ?? []}
            truncated={snapshot?.truncated ?? false}
            snapshot={snapshot}
            comparisonMeta={comparisonMeta}
            refreshing={refreshing}
            onRefresh={refresh}
            openFile={openFile}
            onOpenFile={next => {
              setOpenFile(next);
              resetCommentError();
            }}
            patchState={file.patchState}
            filePending={file.fileQuery.isPending}
            fileFailed={file.fileQuery.isError}
            commentsForFile={file.commentsForFile}
            commentsDisabledReason={commentsDisabledReason}
            onTapLine={openComment}
            onRetryFile={() => {
              refresh();
              void file.fileQuery.refetch();
            }}
          />
        )}
      </View>
      {draft.comments.length > 0 ? (
        <ScreenFooter>
          <Button
            onPress={() => {
              setReviewOpen(true);
            }}
            testID="session-changes-review-open"
          >
            <Text>
              {t('agentChat.sessionChanges.reviewTitle', { count: draft.comments.length })}
            </Text>
          </Button>
        </ScreenFooter>
      ) : null}
      {commentTarget === null ? null : (
        <SessionChangesCommentDialog
          path={openFile?.path ?? ''}
          line={commentTarget.anchor.range.startLine}
          initialText={initialCommentText}
          editing={commentTarget.existingId !== undefined}
          onCancel={cancelComment}
          onSubmit={submitComment}
        />
      )}
      <SessionChangesReviewSheet
        visible={reviewOpen}
        draft={draft}
        commentStatuses={commentStatuses}
        block={reviewBlock}
        error={sendError}
        sending={sending}
        onClose={() => {
          setReviewOpen(false);
          setSendError(undefined);
        }}
        onSend={() => {
          void sendReview();
        }}
        onDiscard={discardReview}
        onRemoveComment={removeComment}
        onRetryVerification={retryVerification}
      />
      {dialog}
    </View>
  );
}
