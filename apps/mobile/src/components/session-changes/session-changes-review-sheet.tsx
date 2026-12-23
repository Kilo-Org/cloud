// The collected review: every comment the reader saved, in one place, with the
// one action that sends them to the agent as a single message.

import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { COMPACT_CONTROL_HIT_SLOP_DP } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import {
  type SessionChangesDraft,
  type SessionChangesReviewBlock,
  type SessionChangesReviewVerificationState,
} from '@/lib/session-changes-review';

const EMPTY_COMMENT_IDS: ReadonlySet<string> = new Set<string>();

/** The sheet's body column on the page gutter, shared by every review state. */
function ReviewSheetBody({ children }: Readonly<{ children: ReactNode }>) {
  return <View className="px-4 pb-6">{children}</View>;
}

function CommentRow({
  path,
  line,
  quote,
  text,
  unapplied,
  onRemove,
}: Readonly<{
  path: string;
  line: number;
  quote: string;
  text: string;
  unapplied: boolean;
  onRemove: () => void;
}>) {
  const { t } = useTranslation();
  return (
    <View className="gap-1 border-b-[0.5px] border-hair-soft py-3">
      <Text variant="caption" numberOfLines={2}>
        {`${isolateLtrBidiText(path)}:${line}`}
      </Text>
      <Text variant="mono" className="text-muted-foreground" numberOfLines={2}>
        {isolateLtrBidiText(quote)}
      </Text>
      {unapplied ? (
        <Text
          variant="caption"
          className="text-warn"
          testID="session-changes-review-unapplied-comment"
        >
          {t('agentChat.sessionChanges.unappliedComment')}
        </Text>
      ) : null}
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
    </View>
  );
}

export function SessionChangesReviewSheet({
  visible,
  draft,
  staleCommentIds,
  verification,
  block,
  error,
  sending,
  onClose,
  onSend,
  onDiscard,
  onRetryVerification,
  onRemoveComment,
}: Readonly<{
  visible: boolean;
  draft: SessionChangesDraft;
  staleCommentIds: ReadonlySet<string>;
  verification: SessionChangesReviewVerificationState;
  block: SessionChangesReviewBlock | undefined;
  error: string | undefined;
  sending: boolean;
  onClose: () => void;
  onSend: () => void;
  onDiscard: () => void;
  onRetryVerification: () => void;
  onRemoveComment: (id: string) => void;
}>) {
  const { t } = useTranslation();
  const unappliedCommentIds =
    verification.status === 'verified' || verification.status === 'unverified'
      ? verification.unappliedCommentIds
      : EMPTY_COMMENT_IDS;
  const sendDisabled =
    block !== undefined ||
    sending ||
    draft.comments.length === 0 ||
    staleCommentIds.size > 0 ||
    verification.status === 'verifying';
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
      />
      <ReviewSheetBody>
        <Text variant="caption" className="pb-1">
          {t('agentChat.sessionChanges.reviewHint')}
        </Text>
        {staleCommentIds.size === 0 || verification.status !== 'idle' ? null : (
          <Text variant="caption" className="text-warn" testID="session-changes-review-stale">
            {t('agentChat.sessionChanges.staleFile')}
          </Text>
        )}
        {verification.status !== 'verifying' ? null : (
          <Text
            variant="caption"
            className="text-muted-foreground"
            testID="session-changes-review-verifying"
          >
            {t('agentChat.sessionChanges.verifying')}
          </Text>
        )}
        {verification.status !== 'unverified' ? null : (
          <View className="flex-row items-center justify-between gap-2 pb-1">
            <Text
              variant="caption"
              className="flex-1 text-warn"
              testID="session-changes-review-unverified"
            >
              {t('agentChat.sessionChanges.unverified')}
            </Text>
            <Button
              variant="outline"
              onPress={onRetryVerification}
              testID="session-changes-review-retry"
            >
              <Text>{t('agentChat.sessionChanges.retryVerification')}</Text>
            </Button>
          </View>
        )}
        {block === undefined ? null : (
          <Text variant="caption" className="text-warn" testID="session-changes-review-block">
            {block.kind === 'read-only'
              ? t('agentChat.sessionChanges.readOnlyReason')
              : t('agentChat.sessionChanges.noAgentModelReason')}
          </Text>
        )}
        <ScrollView className="max-h-96" testID="session-changes-review-comments">
          {draft.comments.map(comment => (
            <CommentRow
              key={comment.id}
              path={comment.anchor.path}
              line={comment.anchor.range.startLine}
              quote={comment.anchor.quote.lines.map(line => line.text.trimEnd()).join('\n')}
              text={comment.text}
              unapplied={unappliedCommentIds.has(comment.id)}
              onRemove={() => {
                onRemoveComment(comment.id);
              }}
            />
          ))}
        </ScrollView>
        {error === undefined ? null : (
          <Text variant="caption" className="pt-2 text-destructive">
            {error}
          </Text>
        )}
        <View className="flex-row justify-between gap-2 pt-4">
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
      </ReviewSheetBody>
    </Sheet>
  );
}
