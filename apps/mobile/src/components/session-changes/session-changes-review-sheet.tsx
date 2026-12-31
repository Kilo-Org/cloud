// The collected review: every comment the reader saved, in one place, with the
// one action that sends them to the agent as a single message.

import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, Pressable, ScrollView, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { announceForA11y } from '@/lib/a11y/announce';
import { useStatusAnnouncement } from '@/lib/a11y/status-announcement';
import { COMPACT_CONTROL_HIT_SLOP_DP } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import {
  type SessionChangesCommentStatus,
  type SessionChangesDraft,
  type SessionChangesReviewBlock,
} from '@/lib/session-changes-review';

const COMMENT_STATUS_MESSAGE_KEYS = {
  verifying: 'agentChat.sessionChanges.commentVerifying',
  unapplied: 'agentChat.sessionChanges.commentUnapplied',
  unverified: 'agentChat.sessionChanges.commentUnverified',
} satisfies Record<SessionChangesCommentStatus, string>;

function CommentRow({
  id,
  path,
  line,
  quote,
  text,
  status,
  onRemove,
  onRetryVerification,
}: Readonly<{
  id: string;
  path: string;
  line: number;
  quote: string;
  text: string;
  status: SessionChangesCommentStatus | undefined;
  onRemove: () => void;
  onRetryVerification: () => void;
}>) {
  const { t } = useTranslation();
  return (
    <View className="gap-1 border-b-[0.5px] border-hair-soft py-3">
      <Text variant="caption" numberOfLines={2}>
        {isolateLtrBidiText(`${path}:${line}`)}
      </Text>
      <Text variant="mono" className="text-muted-foreground" numberOfLines={2}>
        {isolateLtrBidiText(quote)}
      </Text>
      <View className="flex-row items-center gap-2">
        <Text className="flex-1 text-sm text-foreground">{text}</Text>
        <Pressable
          onPress={onRemove}
          accessibilityRole="button"
          accessibilityLabel={t('agentChat.sessionChanges.removeComment')}
          // A text action is as wide as its label, not a square: the 32pt
          // square squeezed "Remove" against its own edges. It keeps the
          // compact height on the spacing scale and takes `px-2` for the label,
          // and the slop lifts the 28pt box to the 44pt touch floor.
          className="h-8 items-center justify-center px-2 active:opacity-70"
          hitSlop={COMPACT_CONTROL_HIT_SLOP_DP}
          testID="session-changes-review-remove-comment"
        >
          <Text variant="caption" className="text-destructive">
            {t('common.remove')}
          </Text>
        </Pressable>
      </View>
      {status === 'verifying' ? (
        <Text
          variant="caption"
          className="text-muted-foreground"
          accessibilityLiveRegion={Platform.OS === 'android' ? 'polite' : undefined}
          testID={`session-changes-review-${id}-verifying`}
        >
          {t('agentChat.sessionChanges.commentVerifying')}
        </Text>
      ) : null}
      {status === 'unapplied' ? (
        <Text
          variant="caption"
          className="text-destructive"
          accessibilityLiveRegion={Platform.OS === 'android' ? 'polite' : undefined}
          testID={`session-changes-review-${id}-unapplied`}
        >
          {t('agentChat.sessionChanges.commentUnapplied')}
        </Text>
      ) : null}
      {status === 'unverified' ? (
        <View className="flex-row items-center gap-2">
          <Text
            variant="caption"
            className="flex-1 text-warn"
            accessibilityLiveRegion={Platform.OS === 'android' ? 'polite' : undefined}
            testID={`session-changes-review-${id}-unverified`}
          >
            {t('agentChat.sessionChanges.commentUnverified')}
          </Text>
          <Pressable
            onPress={onRetryVerification}
            accessibilityRole="button"
            accessibilityLabel={t('common.retry')}
            className="h-8 items-center justify-center px-2 active:opacity-70"
            hitSlop={COMPACT_CONTROL_HIT_SLOP_DP}
            testID={`session-changes-review-${id}-retry`}
          >
            <Text variant="caption" className="text-primary">
              {t('common.retry')}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

export function SessionChangesReviewSheet({
  visible,
  draft,
  commentStatuses,
  block,
  error,
  sending,
  onClose,
  onSend,
  onDiscard,
  onRemoveComment,
  onRetryVerification,
}: Readonly<{
  visible: boolean;
  draft: SessionChangesDraft;
  commentStatuses: ReadonlyMap<string, SessionChangesCommentStatus>;
  block: SessionChangesReviewBlock | undefined;
  error: string | undefined;
  sending: boolean;
  onClose: () => void;
  onSend: () => void;
  onDiscard: () => void;
  onRemoveComment: (id: string) => void;
  onRetryVerification: () => void;
}>) {
  const { t } = useTranslation();
  const statuses = new Set(commentStatuses.values());
  const hasUnapplied = statuses.has('unapplied');
  const hasUnverified = statuses.has('unverified');
  const sendDisabled =
    block !== undefined || sending || draft.comments.length === 0 || hasUnapplied || hasUnverified;
  let blockMessage: string | null = null;
  if (block !== undefined) {
    blockMessage = t(
      block.kind === 'read-only'
        ? 'agentChat.sessionChanges.readOnlyReason'
        : 'agentChat.sessionChanges.noAgentModelReason'
    );
  }
  const unappliedMessage = hasUnapplied ? t('agentChat.sessionChanges.commentsNotApplied') : null;
  const unverifiedMessage = hasUnverified ? t('agentChat.sessionChanges.commentsUnverified') : null;
  const commentMessages = draft.comments.flatMap(comment => {
    const status = commentStatuses.get(comment.id);
    return status === undefined
      ? []
      : [{ id: comment.id, message: t(COMMENT_STATUS_MESSAGE_KEYS[status]) }];
  });
  const previousAnnouncementsRef = useRef<{
    visible: boolean;
    comments: Map<string, string>;
    unapplied: string | null;
    unverified: string | null;
  } | null>(null);
  useStatusAnnouncement(visible ? blockMessage : null);
  useStatusAnnouncement(visible ? (error ?? null) : null);
  useEffect(() => {
    const previous = previousAnnouncementsRef.current;
    const current = {
      visible,
      comments: new Map(commentMessages.map(comment => [comment.id, comment.message])),
      unapplied: visible ? unappliedMessage : null,
      unverified: visible ? unverifiedMessage : null,
    };
    previousAnnouncementsRef.current = current;
    if (!visible || Platform.OS !== 'ios') {
      return;
    }
    const opening = previous === null || !previous.visible;
    const previousComments = previous?.comments;
    let announcedCommentChange = false;
    for (const comment of commentMessages) {
      if (opening || previousComments?.get(comment.id) !== comment.message) {
        announceForA11y(comment.message);
        announcedCommentChange = true;
      }
    }
    // Status changes are already spoken; skip aggregate warnings to avoid duplicates.
    if (opening || !announcedCommentChange) {
      if (current.unapplied !== null && current.unapplied !== previous?.unapplied) {
        announceForA11y(current.unapplied);
      }
      if (current.unverified !== null && current.unverified !== previous?.unverified) {
        announceForA11y(current.unverified);
      }
    }
  }, [commentMessages, t, unappliedMessage, unverifiedMessage, visible]);
  return (
    <Sheet visible={visible} onClose={onClose} dismissGestures={false}>
      <SheetHeader
        title={t('agentChat.sessionChanges.reviewTitle', { count: draft.comments.length })}
        onDone={onClose}
        doneLabel={t('common.close')}
        // The sheet sizes to its content and never reaches the window top, so
        // the header reserves no status-bar clearance — the half-detent rule
        // the environment and reaction pickers follow.
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <View className="px-4 pb-6 pt-3">
        <Text variant="caption" className="pb-1">
          {t('agentChat.sessionChanges.reviewHint')}
        </Text>
        {block === undefined ? null : (
          <Text
            variant="caption"
            className="text-warn"
            accessibilityRole="alert"
            accessibilityLiveRegion={Platform.OS === 'android' ? 'polite' : undefined}
            testID="session-changes-review-block"
          >
            {blockMessage}
          </Text>
        )}
        <ScrollView className="max-h-96" testID="session-changes-review-comments">
          {draft.comments.map(comment => (
            <CommentRow
              key={comment.id}
              id={comment.id}
              path={comment.anchor.path}
              line={comment.anchor.range.startLine}
              quote={comment.anchor.quote.lines.map(line => line.text.trimEnd()).join('\n')}
              text={comment.text}
              status={commentStatuses.get(comment.id)}
              onRemove={() => {
                onRemoveComment(comment.id);
              }}
              onRetryVerification={onRetryVerification}
            />
          ))}
        </ScrollView>
        {hasUnapplied ? (
          <Text
            variant="caption"
            className="pt-2 text-warn"
            accessibilityRole="alert"
            accessibilityLiveRegion={Platform.OS === 'android' ? 'polite' : undefined}
            testID="session-changes-review-blocking-unapplied"
          >
            {unappliedMessage}
          </Text>
        ) : null}
        {hasUnverified ? (
          <Text
            variant="caption"
            className="pt-2 text-warn"
            accessibilityRole="alert"
            accessibilityLiveRegion={Platform.OS === 'android' ? 'polite' : undefined}
            testID="session-changes-review-blocking-unverified"
          >
            {unverifiedMessage}
          </Text>
        ) : null}
        {error === undefined ? null : (
          <Text
            variant="caption"
            className="pt-2 text-destructive"
            accessibilityRole="alert"
            accessibilityLiveRegion={Platform.OS === 'android' ? 'polite' : undefined}
            testID="session-changes-review-error"
          >
            {error}
          </Text>
        )}
        {/* The action row bleeds past the body gutter and paints it back, so
            the buttons keep the same 14dp page gutter as the sheet body. */}
        <View className="-mx-4 flex-row justify-between gap-2 px-4 pt-4">
          <Button
            variant="outline"
            onPress={onDiscard}
            disabled={sending}
            testID="session-changes-review-discard"
          >
            <Text>{t('common.discard')}</Text>
          </Button>
          <Button
            onPress={onSend}
            loading={sending}
            disabled={sendDisabled}
            accessibilityLabel={t('agentChat.sessionChanges.sendReview')}
            testID="session-changes-review-send"
          >
            <Text>{t('agentChat.sessionChanges.sendReview')}</Text>
          </Button>
        </View>
      </View>
    </Sheet>
  );
}
