import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, View } from 'react-native';
import { type ParsedWorktreeReview } from '@kilocode/app-shared/worktree-review';

import { SheetHeader } from '@/components/sheet-header';
import { Card } from '@/components/ui/card';
import { MessageSquareText } from '@/components/ui/icons';
import { RowChevron } from '@/components/ui/row-chevron';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { ltrValueTextStyle } from '@/lib/rtl-text';
import { cn } from '@/lib/utils';

import {
  getWorktreeReviewQuoteText,
  getWorktreeReviewStats,
  groupWorktreeReviewComments,
} from './worktree-review-message-model';

export function WorktreeReviewMessageCard({ review }: Readonly<{ review: ParsedWorktreeReview }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const [open, setOpen] = useState(false);
  const { fileCount, commentCount } = getWorktreeReviewStats(review);
  const files = t('agentChat.worktreeReviewMessage.fileCount', { count: fileCount });
  const comments = t('agentChat.worktreeReviewMessage.commentCount', { count: commentCount });
  const summary = `${files} · ${comments}`;
  const groups = groupWorktreeReviewComments(review.comments);
  const close = () => {
    setOpen(false);
  };
  return (
    <>
      <Card padding="none" className="w-full">
        <Pressable
          className={cn(ROW_TARGET_CLASS, 'gap-2 p-4 active:opacity-70')}
          onPress={() => {
            setOpen(true);
          }}
          accessibilityRole="button"
          accessibilityLabel={t('agentChat.worktreeReviewMessage.accessibilityLabel', { summary })}
        >
          <View className="flex-row items-center gap-2">
            <MessageSquareText size={16} color={colors.mutedForeground} />
            <Text className="min-w-0 flex-1 text-sm" numberOfLines={1}>
              {t('agentChat.worktreeReviewMessage.title')}
            </Text>
            <RowChevron />
          </View>
          <Text variant="caption">{summary}</Text>
        </Pressable>
      </Card>
      <Sheet visible={open} onClose={close}>
        <SheetHeader
          variant="close"
          title={t('agentChat.worktreeReviewMessage.detailsTitle', { total: commentCount })}
          onDone={close}
          topInset="never"
          underHandle
          surfaceClassName="bg-card"
        />
        <View className="px-4 pb-6 pt-3">
          <Text variant="caption" className="pb-2">
            {t('agentChat.worktreeReviewMessage.readOnlyDescription')}
          </Text>
          <ScrollView className="max-h-96">
            {review.overall ? (
              <View className="gap-1 pb-4">
                <Text className="text-sm font-medium">
                  {t('agentChat.worktreeReviewMessage.overallComment')}
                </Text>
                <Text className="text-sm" direction="auto">
                  {review.overall}
                </Text>
              </View>
            ) : null}
            {groups.map(group => (
              <View key={group.path} className="gap-2 border-b-[0.5px] border-hair-soft py-3">
                <Text
                  variant="mono"
                  className="text-sm"
                  style={ltrValueTextStyle()}
                  selectable={false}
                >
                  {isolateLtrBidiText(group.path)}
                </Text>
                {group.comments.map(comment => {
                  const range = comment.anchor.range;
                  const rangeLabel =
                    range.startLine === range.endLine
                      ? t('agentChat.worktreeReviewMessage.singleLine', { line: range.startLine })
                      : t('agentChat.worktreeReviewMessage.lineRange', {
                          start: range.startLine,
                          end: range.endLine,
                        });
                  const quote = getWorktreeReviewQuoteText(comment);
                  return (
                    <View key={comment.id} className="gap-1">
                      <Text variant="caption" style={ltrValueTextStyle()}>
                        {rangeLabel}
                      </Text>
                      <View className="border-s-2 border-hair-soft ps-2">
                        <Text
                          variant="mono"
                          className="text-xs text-muted-foreground"
                          style={ltrValueTextStyle()}
                          selectable={false}
                        >
                          {quote}
                        </Text>
                      </View>
                      <Text className="text-sm" direction="auto">
                        {comment.text}
                      </Text>
                    </View>
                  );
                })}
              </View>
            ))}
          </ScrollView>
        </View>
      </Sheet>
    </>
  );
}
