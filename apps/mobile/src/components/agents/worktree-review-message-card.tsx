import {
  type ParsedWorktreeReview,
  type WorktreeReviewComment,
  type WorktreeReviewRange,
} from '@kilocode/app-shared/worktree-review';
import { type TFunction } from 'i18next';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';

import { SheetHeader } from '@/components/sheet-header';
import { MessageSquareText } from '@/components/ui/icons';
import { Sheet } from '@/components/ui/sheet';
import { Text, TextClassContext } from '@/components/ui/text';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText, LTR_ISOLATE_CLOSE, LTR_ISOLATE_OPEN } from '@/lib/bidi';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { LTR_TEXT_DIRECTION } from '@/lib/rtl-text';
import { resolveAlphaColor } from '@/lib/theme-color';
import { cn } from '@/lib/utils';

const SCROLL_BOTTOM_FADE_STYLE = {
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: 0,
  height: 24,
} as const;

function groupCommentsByPath(
  comments: readonly WorktreeReviewComment[]
): { path: string; comments: WorktreeReviewComment[] }[] {
  const groups = new Map<string, WorktreeReviewComment[]>();
  for (const comment of comments) {
    const path = comment.anchor.path;
    const existing = groups.get(path);
    if (existing) {
      existing.push(comment);
    } else {
      groups.set(path, [comment]);
    }
  }
  return [...groups.entries()].map(([path, grouped]) => ({ path, comments: grouped }));
}

function formatRange(range: WorktreeReviewRange, t: TFunction): string {
  if (range.startLine === range.endLine) {
    return t('agentChat.worktreeReviewMessage.rangeSingle', {
      line: isolateLtrBidiText(String(range.startLine)),
    });
  }
  // Open the LTR isolate in the first placeholder and close it in the second
  // so the whole `start–end` range stays one left-to-right run inside an RTL
  // sentence instead of reordering to `end–start`.
  return t('agentChat.worktreeReviewMessage.rangeMultiple', {
    startLine: `${LTR_ISOLATE_OPEN}${range.startLine}`,
    endLine: `${range.endLine}${LTR_ISOLATE_CLOSE}`,
  });
}

/**
 * Structured transcript card for a serialized worktree review message. Tapping
 * it opens a read-only native sheet with the overall comment and the comments
 * grouped by file. The raw message stays available through the transcript's
 * copy actions, so this card does not replace that text on the clipboard.
 */
export function WorktreeReviewMessageCard({
  review,
  initialOpen = false,
  onLongPress,
}: Readonly<{
  review: ParsedWorktreeReview;
  initialOpen?: boolean;
  onLongPress?: () => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const [open, setOpen] = useState(initialOpen);
  const fileCount = new Set(review.comments.map(comment => comment.anchor.path)).size;
  const commentCount = review.comments.length;
  const summary = t('agentChat.worktreeReviewMessage.summary', {
    files: t('agentChat.worktreeReviewMessage.fileCount', { count: fileCount }),
    comments: t('agentChat.worktreeReviewMessage.commentCount', { count: commentCount }),
  });
  const groups = groupCommentsByPath(review.comments);

  return (
    <>
      <Pressable
        onPress={() => {
          setOpen(true);
        }}
        onLongPress={onLongPress}
        accessibilityRole="button"
        accessibilityLabel={t('agentChat.worktreeReviewMessage.accessibilityLabel', { summary })}
        className={cn(
          ROW_TARGET_CLASS,
          'w-full items-start justify-center gap-1 active:opacity-70'
        )}
      >
        <View className="flex-row items-center gap-2">
          <MessageSquareText size={16} color={colors.accentSoftForeground} />
          <Text className="text-sm font-medium text-accent-soft-foreground">
            {t('agentChat.worktreeReviewMessage.cardTitle')}
          </Text>
        </View>
        <Text className="text-xs text-accent-soft-foreground">{summary}</Text>
      </Pressable>
      {/* The card sits inside Bubble's TextClassContext (the user-bubble ink),
          but the sheet paints the app card surface in its own window. Reset the
          inherited ink so captions and headings resolve against the sheet theme
          instead of the bubble's near-black accent ink. */}
      <TextClassContext.Provider value={undefined}>
        <Sheet
          visible={open}
          dismissGestures={false}
          onClose={() => {
            setOpen(false);
          }}
        >
          <SheetHeader
            title={t('agentChat.worktreeReviewMessage.sheetTitle', { count: commentCount })}
            variant="close"
            onDone={() => {
              setOpen(false);
            }}
            topInset="never"
            underHandle
            surfaceClassName="bg-card"
          />
          <View className="px-4 pb-6 pt-3">
            <Text variant="caption" className="pb-3">
              {t('agentChat.worktreeReviewMessage.description')}
            </Text>
            <View>
              <ScrollView className="max-h-96" contentContainerClassName="pb-8">
                {review.overall ? (
                  <View className="gap-1 pb-4">
                    <Text variant="heading">
                      {t('agentChat.worktreeReviewMessage.overallComment')}
                    </Text>
                    <Text direction="auto" className="text-sm text-foreground">
                      {review.overall}
                    </Text>
                  </View>
                ) : null}
                {groups.map(group => (
                  <View key={group.path} className="gap-2 pb-4">
                    <Text variant="mono" style={LTR_TEXT_DIRECTION} className="text-foreground">
                      {isolateLtrBidiText(group.path)}
                    </Text>
                    {group.comments.map(comment => (
                      <View
                        key={comment.id}
                        className="gap-1 rounded-md border border-border px-3 py-2 dark:border-neutral-700"
                      >
                        <Text variant="caption">{formatRange(comment.anchor.range, t)}</Text>
                        <Text direction="auto" className="text-sm text-foreground">
                          {comment.text}
                        </Text>
                      </View>
                    ))}
                  </View>
                ))}
              </ScrollView>
              <LinearGradient
                pointerEvents="none"
                colors={[resolveAlphaColor(colors.card, 0), colors.card]}
                start={{ x: 0.5, y: 0 }}
                end={{ x: 0.5, y: 1 }}
                style={SCROLL_BOTTOM_FADE_STYLE}
              />
            </View>
          </View>
        </Sheet>
      </TextClassContext.Provider>
    </>
  );
}
