import {
  COUNCIL_MAX_REQUIRED_LABELS,
  COUNCIL_REQUIRED_LABEL_MAX_LENGTH,
} from '@kilocode/app-shared/code-review';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Input } from '@/components/ui/input';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { parseRequiredLabels } from '@/lib/code-reviewer-council';
import { formatNumber } from '@/lib/format';
import { REWRITTEN_INPUT_AUTO_CORRECT } from '@/lib/input-suggestions';

/**
 * The council's required-labels editor. Its draft state lives here rather than
 * on the council screen so a keystroke re-renders only this field, never the
 * repository, specialist, or strategy sections beside it.
 */
export function CouncilLabelsSection({
  savedLabels,
  disabled,
  onWrite,
}: Readonly<{
  savedLabels: string;
  disabled: boolean;
  onWrite: (labels: string[]) => void;
}>) {
  const { t } = useTranslation();
  // The labels field is a draft with an explicit commit (its own field, unlike
  // the switches), so it starts from the saved list and only follows the server
  // when a save changes it — a background refetch must not overwrite typing.
  const [labelsText, setLabelsText] = useState(savedLabels);
  const [labelsBaseline, setLabelsBaseline] = useState(savedLabels);
  useEffect(() => {
    if (labelsBaseline === savedLabels) {
      return;
    }
    setLabelsBaseline(savedLabels);
    setLabelsText(savedLabels);
  }, [labelsBaseline, savedLabels]);

  const commitLabels = () => {
    const parsed = parseRequiredLabels(labelsText);
    if (!parsed.ok) {
      // The draft stays as typed: a partial save would gate on a list the user
      // never wrote. Both messages carry the server's own cap.
      announcingToast.error(
        parsed.problem === 'tooMany'
          ? t('codeReviewer.council.tooManyLabels', {
              maximum: formatNumber(COUNCIL_MAX_REQUIRED_LABELS, i18n.language),
            })
          : t('codeReviewer.council.labelTooLong', {
              maximum: formatNumber(COUNCIL_REQUIRED_LABEL_MAX_LENGTH, i18n.language),
            })
      );
      return;
    }
    if (parsed.labels.join(', ') === savedLabels) {
      return;
    }
    onWrite(parsed.labels);
  };

  return (
    <Section label={t('codeReviewer.council.labels')}>
      <Input
        value={labelsText}
        // A save/refetch rewrites the field's controlled value, so the
        // framework suggestion popup stays off — it crashes against
        // rewritten text (see REWRITTEN_INPUT_AUTO_CORRECT).
        autoCorrect={REWRITTEN_INPUT_AUTO_CORRECT}
        editable={!disabled}
        accessibilityState={{ disabled }}
        accessibilityLabel={t('codeReviewer.council.labels')}
        placeholder={t('codeReviewer.council.labelsPlaceholder')}
        onChangeText={setLabelsText}
        onEndEditing={commitLabels}
        onSubmitEditing={commitLabels}
      />
      <Text variant="muted" className="text-xs">
        {t('codeReviewer.council.labelsDescription')}
      </Text>
    </Section>
  );
}
