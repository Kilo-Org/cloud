import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  formatReviewAttemptLabel,
  orderReviewAttempts,
  type ReviewAttemptSummary,
} from '@/components/code-reviewer/review-spectator-behavior';
import { Button } from '@/components/ui/button';
import { ChevronDown } from '@/components/ui/icons';
import { MenuSheet } from '@/components/ui/menu-sheet';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

type ReviewAttemptPickerProps = Readonly<{
  attempts: readonly ReviewAttemptSummary[];
  selectedAttemptId: string | undefined;
  onSelect: (attemptId: string) => void;
  initiallyOpen?: boolean;
}>;

/**
 * Compact single-select attempt picker for a retried review's transcript.
 * Renders nothing when there is no choice to make.
 */
export function ReviewAttemptPicker({
  attempts,
  selectedAttemptId,
  onSelect,
  initiallyOpen = false,
}: ReviewAttemptPickerProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const [open, setOpen] = useState(initiallyOpen);

  if (attempts.length < 2) {
    return null;
  }

  const orderedAttempts = orderReviewAttempts(attempts);
  const selectedAttempt = orderedAttempts.find(attempt => attempt.id === selectedAttemptId);
  const selectedLabel = selectedAttempt
    ? formatReviewAttemptLabel(selectedAttempt, t)
    : t('codeReviewer.reviewDetail.selectAttempt');
  const options = orderedAttempts.map(attempt => ({
    label: formatReviewAttemptLabel(attempt, t),
    selected: attempt.id === selectedAttemptId,
  }));

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        accessibilityLabel={selectedLabel}
        onPress={() => {
          setOpen(true);
        }}
      >
        <Text className="min-w-0 shrink" numberOfLines={1}>
          {selectedLabel}
        </Text>
        <ChevronDown size={14} color={colors.mutedForeground} />
      </Button>
      <MenuSheet
        visible={open}
        title={t('codeReviewer.reviewDetail.selectAttempt')}
        options={options}
        cancelLabel={t('common.cancel')}
        onSelect={index => {
          const attempt = orderedAttempts[index];
          setOpen(false);
          if (attempt !== undefined) {
            onSelect(attempt.id);
          }
        }}
        onClose={() => {
          setOpen(false);
        }}
      />
    </>
  );
}
