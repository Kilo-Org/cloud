import { type ParsedWorktreeReview } from '@kilocode/app-shared/worktree-review';
import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { Card } from '@/components/ui/card';
import { MessageSquareText } from '@/components/ui/icons';
import { RowChevron } from '@/components/ui/row-chevron';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

type ParsedWorktreeReviewComment = ParsedWorktreeReview['comments'][number];

function groupCommentsByPath(
  comments: readonly ParsedWorktreeReviewComment[]
): { path: string; comments: ParsedWorktreeReviewComment[] }[] {
  const groups: { path: string; comments: ParsedWorktreeReviewComment[] }[] = [];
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

/**
 * Compact transcript card for serialized worktree review feedback. Tapping it
 * opens a read-only detail sheet with the overall comment and each quote.
 */
export function WorktreeReviewMessageCard({ review }: Readonly<{ review: ParsedWorktreeReview }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const [open, setOpen] = useState(false);
  const commentCount = review.comments.length;
  const fileCount = new Set(review.comments.map(comment => comment.anchor.path)).size;
  const summary = `${t('agentChat.toolCard.filesBadge', {
    count: fileCount,
    displayCount: String(fileCount),
  })} · ${t('prReview.discussion.comment', {
    count: commentCount,
    displayCount: String(commentCount),
  })}`;
  const groups = groupCommentsByPath(review.comments);

  return (
    <>
      <Card padding="none" className="w-full">
        <Pressable
          onPress={() => {
            setOpen(true);
          }}
          accessibilityRole="button"
          accessibilityLabel={t('agentChat.transcriptCards.reviewCardAccessibility', { summary })}
          className={cn(
            ROW_TARGET_CLASS,
            'flex-row items-center gap-3 px-4 py-3 active:opacity-70'
          )}
        >
          <MessageSquareText size={16} color={colors.mutedForeground} />
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="text-sm font-medium" numberOfLines={1}>
              {t('agentChat.transcriptCards.reviewFeedbackTitle')}
            </Text>
            <Text variant="caption" numberOfLines={1}>
              {summary}
            </Text>
          </View>
          <RowChevron />
        </Pressable>
      </Card>
      <Sheet
        visible={open}
        onClose={() => {
          setOpen(false);
        }}
      >
        <SheetHeader
          title={t('agentChat.transcriptCards.reviewDetailsTitle')}
          onDone={() => {
            setOpen(false);
          }}
          variant="close"
          topInset="never"
          underHandle
          surfaceClassName="bg-card"
        />
        <View className="px-4 pb-6 pt-3">
          <Text variant="caption" className="pb-2">
            {t('agentChat.transcriptCards.reviewDetailsDescription')}
          </Text>
          <ScrollView className="max-h-96">
            <View className="gap-4">
              {review.overall ? (
                <View className="gap-2">
                  <Text variant="heading">
                    {t('agentChat.transcriptCards.reviewOverallComment')}
                  </Text>
                  <Card>
                    <Text className="text-sm text-foreground">{review.overall}</Text>
                  </Card>
                </View>
              ) : null}
              {groups.map(group => (
                <View key={group.path} className="gap-2">
                  <Text variant="mono" className="text-sm text-foreground" numberOfLines={2}>
                    {group.path}
                  </Text>
                  {group.comments.map(comment => (
                    <Card key={comment.id}>
                      <Text variant="caption">
                        {comment.anchor.range.startLine === comment.anchor.range.endLine
                          ? t('agentChat.transcriptCards.reviewRangeLine', {
                              line: comment.anchor.range.startLine,
                            })
                          : t('agentChat.transcriptCards.reviewRangeLines', {
                              startLine: comment.anchor.range.startLine,
                              endLine: comment.anchor.range.endLine,
                            })}
                      </Text>
                      <View className="gap-1 rounded-md bg-background p-2">
                        {comment.anchor.quote.lines.map(line => (
                          <View
                            key={`${comment.id}-${line.lineNumber}-${line.kind}`}
                            className="flex-row items-start gap-2"
                          >
                            <Text variant="mono" className="text-xs text-muted-foreground">
                              {String(line.lineNumber)}
                            </Text>
                            <Text variant="mono" className="min-w-0 flex-1 text-xs text-foreground">
                              {line.text.trimEnd()}
                            </Text>
                          </View>
                        ))}
                      </View>
                      <Text className="text-sm text-foreground">{comment.text}</Text>
                    </Card>
                  ))}
                </View>
              ))}
            </View>
          </ScrollView>
        </View>
      </Sheet>
    </>
  );
}
