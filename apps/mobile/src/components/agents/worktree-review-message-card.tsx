import {
  type ParsedWorktreeReview,
  type WorktreeReviewRange,
} from '@kilocode/app-shared/worktree-review';
import { type TFunction } from 'i18next';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, useColorScheme, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SheetHeader } from '@/components/sheet-header';
import { Card } from '@/components/ui/card';
import { MessageSquareText } from '@/components/ui/icons';
import { RowChevron } from '@/components/ui/row-chevron';
import { Text } from '@/components/ui/text';
import { useSheetHost } from '@/components/ui/use-sheet-host';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { formatNumber } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

import { SessionPageSheet } from './session-page-sheet';

type ReviewCommentList = ParsedWorktreeReview['comments'];

function groupCommentsByPath(comments: ReviewCommentList) {
  const groups: { path: string; comments: ReviewCommentList }[] = [];
  const indexByPath = new Map<string, number>();
  for (const comment of comments) {
    const path = comment.anchor.path;
    const index = indexByPath.get(path);
    if (index === undefined) {
      indexByPath.set(path, groups.length);
      groups.push({ path, comments: [comment] });
    } else {
      groups[index]?.comments.push(comment);
    }
  }
  return groups;
}

function formatReviewRange(range: WorktreeReviewRange, language: string, t: TFunction): string {
  const start = formatNumber(range.startLine, language);
  if (range.startLine === range.endLine) {
    return t('agentChat.transcriptCards.worktreeReview.line', { line: start });
  }
  return t('agentChat.transcriptCards.worktreeReview.lines', {
    start,
    end: formatNumber(range.endLine, language),
  });
}

/**
 * Compact transcript card for feedback a person sent from the worktree review
 * screen. The card opens a read-only sheet with the overall comment and every
 * file's review comments. Ordinary or malformed prompts never reach this card.
 */
export function WorktreeReviewMessageCard({ review }: Readonly<{ review: ParsedWorktreeReview }>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const chevronColor = useColorScheme() === 'dark' ? colors.ink2 : colors.mutedForeground;
  const [open, setOpen] = useState(false);
  const { mounted, onDismiss } = useSheetHost(open);
  const fileCount = new Set(review.comments.map(comment => comment.anchor.path)).size;
  const commentCount = review.comments.length;
  const summary = t('agentChat.transcriptCards.worktreeReview.summary', {
    files: formatNumber(fileCount, i18n.language),
    comments: formatNumber(commentCount, i18n.language),
  });

  return (
    <>
      <Card padding="none" className="w-full">
        <Pressable
          className={cn(ROW_TARGET_CLASS, 'gap-2 p-4 active:opacity-70')}
          onPress={() => {
            setOpen(true);
          }}
          accessibilityRole="button"
          accessibilityLabel={t('agentChat.transcriptCards.worktreeReview.cardAccessibility', {
            summary,
          })}
        >
          <View className="flex-row items-center gap-2">
            <MessageSquareText size={16} color={colors.mutedForeground} />
            <Text className="min-w-0 flex-1 text-sm font-medium" numberOfLines={2}>
              {t('agentChat.transcriptCards.worktreeReview.title')}
            </Text>
            <RowChevron color={chevronColor} />
          </View>
          <Text variant="caption" numberOfLines={2}>
            {summary}
          </Text>
        </Pressable>
      </Card>
      {mounted ? (
        <WorktreeReviewDetailsSheet
          visible={open}
          review={review}
          onClose={() => {
            setOpen(false);
          }}
          onDismiss={onDismiss}
        />
      ) : null}
    </>
  );
}

function WorktreeReviewDetailsSheet({
  visible,
  review,
  onClose,
  onDismiss,
}: Readonly<{
  visible: boolean;
  review: ParsedWorktreeReview;
  onClose: () => void;
  onDismiss: () => void;
}>) {
  const insets = useSafeAreaInsets();
  const { t, i18n } = useTranslation();
  const groups = groupCommentsByPath(review.comments);

  return (
    <SessionPageSheet visible={visible} onClose={onClose} onDismiss={onDismiss} dismissible>
      <SheetHeader
        title={t('agentChat.transcriptCards.worktreeReview.sheetTitle', {
          commentCount: formatNumber(review.comments.length, i18n.language),
        })}
        onDone={onClose}
        doneLabel={t('common.done')}
        topInset="ios-page-sheet"
      />
      <ScrollView className="flex-1" contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}>
        <Text variant="muted">
          {t('agentChat.transcriptCards.worktreeReview.sheetDescription')}
        </Text>
        {review.overall ? (
          <View className="gap-1">
            <Text variant="caption">
              {t('agentChat.transcriptCards.worktreeReview.overallComment')}
            </Text>
            <Text direction="auto" className="text-sm">
              {review.overall}
            </Text>
          </View>
        ) : null}
        {groups.map(group => (
          <Card key={group.path} className="w-full">
            <Text variant="mono" direction="auto" numberOfLines={2} ellipsizeMode="middle">
              {group.path}
            </Text>
            <View className="gap-3">
              {group.comments.map(comment => (
                <View key={comment.id} className="gap-1">
                  <Text variant="caption">
                    {formatReviewRange(comment.anchor.range, i18n.language, t)}
                  </Text>
                  <Text direction="auto" className="text-sm">
                    {comment.text}
                  </Text>
                </View>
              ))}
            </View>
          </Card>
        ))}
      </ScrollView>
      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}
