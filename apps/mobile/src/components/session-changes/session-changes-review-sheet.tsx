// The collected review: every comment the reader saved, in one place, with the
// one action that sends them to the agent as a single message.

import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { COMPACT_CONTROL_HIT_SLOP_DP } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  type SessionChangesDraft,
  type SessionChangesReviewBlock,
} from '@/lib/session-changes-review';

type CommentVerificationState = 'verifying' | 'unapplied' | 'unverified';

function verificationCopyKey(status: CommentVerificationState): string {
  if (status === 'verifying') {
    return 'agentChat.sessionChanges.verifyingComment';
  }
  if (status === 'unapplied') {
    return 'agentChat.sessionChanges.unappliedComment';
  }
  return 'agentChat.sessionChanges.unverifiedComment';
}

function CommentRow({
  path,
  line,
  quote,
  text,
  status,
  onRemove,
}: Readonly<{
  path: string;
  line: number;
  quote: string;
  text: string;
  status: CommentVerificationState | undefined;
  onRemove: () => void;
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
      {status === undefined ? null : (
        <Text
          variant="caption"
          className={status === 'verifying' ? 'text-muted-foreground' : 'text-warn'}
          testID={`session-changes-review-comment-${status}`}
        >
          {t(verificationCopyKey(status))}
        </Text>
      )}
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

/**
 * The sheet's body sits in a component of its own so the design gate measures
 * its columns from the sheet surface: a host view only carries six owner names,
 * and a shorter tree let a container inside the sheet be read as the presented
 * surface itself, offsetting its content from the page gutter.
 */
function SessionChangesReviewSheetBody({
  draft,
  verifyingCommentIds,
  unappliedCommentIds,
  unverifiedCommentIds,
  block,
  error,
  sending,
  onSend,
  onDiscard,
  onRemoveComment,
  onRetryVerification,
}: Readonly<{
  draft: SessionChangesDraft;
  verifyingCommentIds: ReadonlySet<string>;
  unappliedCommentIds: ReadonlySet<string>;
  unverifiedCommentIds: ReadonlySet<string>;
  block: SessionChangesReviewBlock | undefined;
  error: string | undefined;
  sending: boolean;
  onSend: () => void;
  onDiscard: () => void;
  onRemoveComment: (id: string) => void;
  onRetryVerification: () => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const verifying = verifyingCommentIds.size > 0;
  const sendDisabled =
    block !== undefined ||
    sending ||
    verifying ||
    unappliedCommentIds.size > 0 ||
    unverifiedCommentIds.size > 0 ||
    draft.comments.length === 0;
  const commentStatus = (id: string): CommentVerificationState | undefined => {
    if (unappliedCommentIds.has(id)) {
      return 'unapplied';
    }
    if (unverifiedCommentIds.has(id)) {
      return 'unverified';
    }
    if (verifyingCommentIds.has(id)) {
      return 'verifying';
    }
    return undefined;
  };
  return (
    <View className="px-4 pb-6">
      <Text variant="caption" className="pb-1">
        {t('agentChat.sessionChanges.reviewHint')}
      </Text>
      {verifying ? (
        <View
          className="flex-row items-center gap-2 py-1"
          testID="session-changes-review-verifying"
        >
          <ActivityIndicator size="small" color={colors.mutedForeground} />
          <Text variant="caption">{t('agentChat.sessionChanges.verifyingComments')}</Text>
        </View>
      ) : null}
      {unappliedCommentIds.size === 0 ? null : (
        <Text variant="caption" className="text-warn" testID="session-changes-review-unapplied">
          {t('agentChat.sessionChanges.unappliedSummary')}
        </Text>
      )}
      {unverifiedCommentIds.size === 0 ? null : (
        <View className="gap-1 py-1">
          <Text variant="caption" className="text-warn" testID="session-changes-review-unverified">
            {t('agentChat.sessionChanges.unverifiedSummary')}
          </Text>
          <Button
            variant="outline"
            size="sm"
            onPress={onRetryVerification}
            testID="session-changes-review-retry-verification"
          >
            <Text>{t('common.retry')}</Text>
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
            status={commentStatus(comment.id)}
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
    </View>
  );
}

export function SessionChangesReviewSheet({
  visible,
  draft,
  verifyingCommentIds,
  unappliedCommentIds,
  unverifiedCommentIds,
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
  verifyingCommentIds: ReadonlySet<string>;
  unappliedCommentIds: ReadonlySet<string>;
  unverifiedCommentIds: ReadonlySet<string>;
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
      <SessionChangesReviewSheetBody
        draft={draft}
        verifyingCommentIds={verifyingCommentIds}
        unappliedCommentIds={unappliedCommentIds}
        unverifiedCommentIds={unverifiedCommentIds}
        block={block}
        error={error}
        sending={sending}
        onSend={onSend}
        onDiscard={onDiscard}
        onRemoveComment={onRemoveComment}
        onRetryVerification={onRetryVerification}
      />
    </Sheet>
  );
}
