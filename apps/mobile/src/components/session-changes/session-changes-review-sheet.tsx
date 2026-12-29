/* eslint-disable max-lines -- the review sheet owns the comment rows, actions and the stacked destination chooser. */
// The collected review: every comment the reader saved, in one place, with the
// one action that sends them to the agent as a single message.

import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, View } from 'react-native';

import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { COMPACT_CONTROL_HIT_SLOP_DP } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import {
  type SessionChangesCommentStatus,
  type SessionChangesDraft,
  type SessionChangesReviewBlock,
  type SessionChangesReviewDestinationPicker,
} from '@/lib/session-changes-review';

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
          testID={`session-changes-review-${id}-verifying`}
        >
          {t('agentChat.sessionChanges.commentVerifying')}
        </Text>
      ) : null}
      {status === 'unapplied' ? (
        <Text
          variant="caption"
          className="text-destructive"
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

function DestinationPickerField({
  destinationPicker,
  selectedLabel,
  onOpen,
}: Readonly<{
  destinationPicker: SessionChangesReviewDestinationPicker;
  selectedLabel: string;
  onOpen: () => void;
}>) {
  const { t } = useTranslation();
  return (
    <View className="pt-3">
      <Pressable
        onPress={onOpen}
        disabled={destinationPicker.locked}
        accessibilityRole="button"
        accessibilityLabel={t('agentChat.sessionChanges.destinationAccessibility', {
          title: selectedLabel,
        })}
        className="flex-row items-center gap-3 py-2 active:opacity-70"
        testID="session-changes-review-destination"
      >
        <View className="min-w-0 flex-1">
          <Text variant="caption" className="text-muted-foreground">
            {t('agentChat.sessionChanges.destination')}
          </Text>
          <Text
            className="text-sm font-medium text-foreground"
            numberOfLines={1}
            testID="session-changes-review-destination-selected"
          >
            {selectedLabel}
          </Text>
        </View>
        <Text variant="caption" className="text-primary">
          {t('agentChat.sessionChanges.changeDestination')}
        </Text>
      </Pressable>
      {destinationPicker.locked ? (
        <Text
          variant="caption"
          className="pt-1 text-warn"
          testID="session-changes-review-destination-locked"
        >
          {t('agentChat.sessionChanges.destinationLocked')}
        </Text>
      ) : null}
    </View>
  );
}

function DestinationPickerSheet({
  visible,
  destinationPicker,
  onClose,
}: Readonly<{
  visible: boolean;
  destinationPicker: SessionChangesReviewDestinationPicker;
  onClose: () => void;
}>) {
  const { t } = useTranslation();
  let body: ReactNode = null;
  if (destinationPicker.isLoading) {
    body = (
      <View testID="session-changes-review-destinations-loading">
        <RowGroup>
          {Array.from({ length: 4 }, (_, index) => (
            <RowSkeleton key={index} subtitle />
          ))}
        </RowGroup>
      </View>
    );
  } else if (destinationPicker.isError) {
    body = (
      <View testID="session-changes-review-destinations-error">
        <QueryError
          variant="server"
          placement="top"
          compact
          title={t('agentChat.sessionChanges.destinationsErrorTitle')}
          message={t('organization.boundary.loadErrorMessage')}
          onRetry={() => {
            destinationPicker.onRetry();
          }}
        />
      </View>
    );
  } else if (destinationPicker.options.length === 0) {
    body = (
      <View className="gap-1 py-4" testID="session-changes-review-destinations-empty">
        <Text className="text-sm font-medium text-foreground">
          {t('agentChat.sessionChanges.destinationsEmptyTitle')}
        </Text>
        <Text variant="caption" className="text-muted-foreground">
          {t('agentChat.sessionChanges.destinationsEmptyDescription')}
        </Text>
      </View>
    );
  } else {
    body = (
      <View className="gap-3">
        <ScrollView className="max-h-96" testID="session-changes-review-destinations">
          <RowGroup>
            {destinationPicker.options.map(option => (
              <ChoiceRow
                key={option.sessionId}
                label={option.title.trim() || option.sessionId}
                description={
                  option.sessionId === destinationPicker.currentSessionId
                    ? t('agentChat.sessionChanges.currentChat')
                    : undefined
                }
                selected={destinationPicker.selected?.sessionId === option.sessionId}
                disabled={destinationPicker.locked}
                onPress={() => {
                  if (destinationPicker.locked) {
                    return false;
                  }
                  destinationPicker.onSelect(option);
                  onClose();
                  return true;
                }}
                testID={`session-changes-review-destination-${option.sessionId}`}
              />
            ))}
          </RowGroup>
        </ScrollView>
        {destinationPicker.hasNextPage ? (
          <Button
            variant="outline"
            onPress={() => {
              destinationPicker.onLoadMore();
            }}
            loading={destinationPicker.isFetchingNextPage}
            disabled={destinationPicker.isFetchingNextPage || destinationPicker.locked}
            testID="session-changes-review-destinations-more"
          >
            <Text>{t('agentChat.sessionChanges.loadMoreDestinations')}</Text>
          </Button>
        ) : null}
      </View>
    );
  }
  return (
    <Sheet visible={visible} onClose={onClose} dismissGestures>
      <SheetHeader
        title={t('agentChat.sessionChanges.destinationPlaceholder')}
        onDone={onClose}
        doneLabel={t('common.close')}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <View className="px-4 pb-6 pt-3">
        <Text variant="caption" className="pb-2">
          {t('agentChat.sessionChanges.destinationHint')}
        </Text>
        {body}
      </View>
    </Sheet>
  );
}

export function SessionChangesReviewSheet({
  visible,
  draft,
  commentStatuses,
  block,
  error,
  sending,
  destinationPicker,
  destinationPickerOpen,
  onDestinationPickerOpenChange,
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
  destinationPicker?: SessionChangesReviewDestinationPicker | undefined;
  destinationPickerOpen?: boolean | undefined;
  onDestinationPickerOpenChange?: ((open: boolean) => void) | undefined;
  onClose: () => void;
  onSend: () => void;
  onDiscard: () => void;
  onRemoveComment: (id: string) => void;
  onRetryVerification: () => void;
}>) {
  const { t } = useTranslation();
  const [localDestinationPickerOpen, setLocalDestinationPickerOpen] = useState(false);
  const pickerOpen = destinationPickerOpen ?? localDestinationPickerOpen;
  const setPickerOpen = (open: boolean) => {
    setLocalDestinationPickerOpen(open);
    onDestinationPickerOpenChange?.(open);
  };
  let hasUnapplied = false;
  let hasUnverified = false;
  for (const status of commentStatuses.values()) {
    if (status === 'unapplied') {
      hasUnapplied = true;
    } else if (status === 'unverified') {
      hasUnverified = true;
    }
  }
  const sendDisabled =
    block !== undefined ||
    sending ||
    draft.comments.length === 0 ||
    hasUnapplied ||
    hasUnverified ||
    destinationPicker?.selected === null;
  const selectedDestinationTitle = destinationPicker?.selected?.title.trim();
  const selectedDestinationLabel =
    selectedDestinationTitle === undefined || selectedDestinationTitle === ''
      ? t('agentChat.sessionChanges.destinationPlaceholder')
      : selectedDestinationTitle;
  return (
    <>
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
              testID="session-changes-review-blocking-unapplied"
            >
              {t('agentChat.sessionChanges.commentsNotApplied')}
            </Text>
          ) : null}
          {hasUnverified ? (
            <Text
              variant="caption"
              className="pt-2 text-warn"
              testID="session-changes-review-blocking-unverified"
            >
              {t('agentChat.sessionChanges.commentsUnverified')}
            </Text>
          ) : null}
          {error === undefined ? null : (
            <Text variant="caption" className="pt-2 text-destructive">
              {error}
            </Text>
          )}
          {destinationPicker === undefined ? null : (
            <DestinationPickerField
              destinationPicker={destinationPicker}
              selectedLabel={selectedDestinationLabel}
              onOpen={() => {
                setPickerOpen(true);
              }}
            />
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
      {destinationPicker === undefined ? null : (
        <DestinationPickerSheet
          visible={visible && pickerOpen}
          destinationPicker={destinationPicker}
          onClose={() => {
            setPickerOpen(false);
          }}
        />
      )}
    </>
  );
}
