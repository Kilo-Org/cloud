// Pending-comment list pieces for the review-submit sheet: mono
// location label, 2-line body excerpt, trash → confirm-delete, and a
// pressable body that opens the comment composer in edit mode.

import { type RefObject, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Trash2 } from '@/components/ui/icons';
import { Pressable, TextInput, View } from 'react-native';

import { announceForA11y, requestA11yFocus } from '@/lib/a11y/announce';
import { COMPACT_CONTROL_BOX_CLASS, COMPACT_H11_HIT_SLOP_DP } from '@/lib/a11y/tap-target';
import { useFormSheetKeyboardVisible } from '@/components/pr-review/pr-form-sheet-chrome';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { type PendingReviewItem } from '@/lib/pr-review/pending-review-provider';
import { cn } from '@/lib/utils';

type PrReviewPendingCommentRowProps = Readonly<{
  item: PendingReviewItem;
  onPress: () => void;
  onDelete: () => void;
  disabled?: boolean;
  /** True when the comment was written against an older commit than the PR head. */
  stale?: boolean;
}>;

export function PrReviewPendingCommentRow({
  item,
  onPress,
  onDelete,
  disabled = false,
  stale = false,
}: PrReviewPendingCommentRowProps) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  const location = pendingCommentLocationLabel(item);

  return (
    <View className="flex-row items-center gap-2 border-t border-hair-soft pt-2">
      <Pressable
        onPress={onPress}
        disabled={disabled}
        hitSlop={COMPACT_H11_HIT_SLOP_DP}
        accessibilityRole="button"
        accessibilityLabel={
          stale
            ? t('prReview.pendingComment.editOutdatedA11y', { location })
            : t('prReview.pendingComment.editA11y', { location })
        }
        className="min-h-11 flex-1 gap-0.5 active:opacity-70"
      >
        <Text className="font-mono-medium text-xs text-muted-foreground" numberOfLines={1}>
          {location}
        </Text>
        <Text className="text-xs text-foreground" numberOfLines={1}>
          {item.body.trim().length > 0 ? item.body : t('prReview.diff.emptyLine')}
        </Text>
        {stale ? (
          <View className="flex-row items-center gap-1.5">
            <View className="rounded-full border border-warn-tile-border bg-warn-tile-bg px-2 py-0.5">
              <Text className="text-xs font-medium text-warn">
                {t('prReview.discussion.outdated')}
              </Text>
            </View>
            <Text className="flex-1 text-xs text-muted-foreground">
              {t('prReview.pendingComment.staleHint')}
            </Text>
          </View>
        ) : null}
      </Pressable>
      <Pressable
        onPress={onDelete}
        disabled={disabled}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={t('prReview.pendingComment.deleteA11y', { location })}
        className={cn(COMPACT_CONTROL_BOX_CLASS, 'rounded-md active:opacity-60')}
      >
        <Trash2 size={14} color={colors.mutedForeground} />
      </Pressable>
    </View>
  );
}

/**
 * Announce a confirmed pending-comment removal and land focus on the
 * always-mounted Review summary input. A toast would paint behind the form
 * sheet on iOS, so the announcement is imperative. `removed` is the caller's
 * confirmed synchronous remove; a stale id announces nothing.
 */
export function focusAfterPendingCommentRemoval(
  inputRef: RefObject<TextInput | null>,
  removed: boolean
): void {
  if (!removed) {
    return;
  }
  announceForA11y(i18n.t('prReview.pendingComment.deletedAnnouncement'));
  requestA11yFocus(inputRef);
}

/** Mono location label matching the composer range format (en dash). */
function pendingCommentLocationLabel(item: {
  path: string;
  line: number;
  startLine?: number;
}): string {
  if (item.startLine !== undefined && item.startLine !== item.line) {
    return `${item.path}:L${item.startLine}–L${item.line}`;
  }
  return `${item.path}:L${item.line}`;
}

export function PendingQueueHint({
  queuedCount,
  staleCount,
}: {
  queuedCount: number;
  staleCount: number;
}) {
  const { t } = useTranslation();
  let message = '';
  if (queuedCount === 0) {
    message = t('prReview.pendingComment.noCommentsQueued');
  } else if (staleCount > 0) {
    message = t('prReview.pendingComment.staleQueueHint');
  } else {
    message = t('prReview.pendingComment.allQueuedHint');
  }
  return (
    <Text variant="muted" className="text-xs">
      {message}
    </Text>
  );
}

export function ReviewSummaryField({
  bodyRef,
  inputRef,
  isDisabled,
  onChange,
  defaultValue = '',
}: {
  bodyRef: RefObject<string>;
  inputRef: RefObject<TextInput | null>;
  isDisabled: boolean;
  onChange: () => void;
  /** Initial summary content (e.g. the attribution footer). Empty by default. */
  defaultValue?: string;
}) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  const keyboardVisible = useFormSheetKeyboardVisible();
  // Place the caret at the start of a prefilled summary once, so the user
  // begins editing at the top instead of after the footer.
  const placedCaretRef = useRef(false);
  return (
    <TextInput
      ref={inputRef}
      defaultValue={defaultValue}
      editable={!isDisabled}
      placeholder={t('prReview.pendingComment.summaryPlaceholder')}
      placeholderTextColor={colors.mutedForeground}
      accessibilityLabel={t('prReview.pendingComment.summaryA11y')}
      onChangeText={value => {
        bodyRef.current = value;
        onChange();
      }}
      onFocus={() => {
        if (!placedCaretRef.current && defaultValue.length > 0) {
          placedCaretRef.current = true;
          inputRef.current?.setNativeProps({ selection: { start: 0, end: 0 } });
        }
      }}
      multiline
      textAlignVertical="top"
      // Keep complete summary lines visible after padding, including with the keyboard open.
      className={cn(
        'min-h-20 rounded-md border border-input bg-background pl-3 pr-3 pt-2 pb-2 text-sm leading-[1.25rem] text-foreground',
        'focus:border-ring',
        keyboardVisible ? 'max-h-20' : 'max-h-32'
      )}
    />
  );
}
