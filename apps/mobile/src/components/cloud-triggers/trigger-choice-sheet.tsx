/**
 * One selection sheet for the trigger form's own pickers: the agent, the
 * environment and the profile.
 *
 * A list here is short (an organization's environments or profiles), and the
 * selection is a tap, so this is a full-window sheet with the rows it has, not
 * the searchable repository picker. It reuses the app's `ChoiceRow`, so every row
 * carries the radio state a screen reader announces.
 */

import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView } from 'react-native';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useDetailScreenBottomPadding } from '@/lib/screen-insets';

/** The pending shape: the sheets list a short, single-line set of choices. */
const SKELETON_ROWS = [0, 1, 2] as const;

export type TriggerChoice = Readonly<{
  /** `null` is the sheet's "nothing chosen" row: no environment, no profile. */
  value: string | null;
  label: string;
  description?: string;
}>;

type TriggerChoiceSheetProps = Readonly<{
  visible: boolean;
  title: string;
  options: readonly TriggerChoice[];
  selected: string | null;
  onSelect: (value: string | null) => void;
  onClose: () => void;
  /** The option read is still pending; placeholder rows stand in for it. */
  isLoading?: boolean;
  /** The option read failed; the sheet shows the failure with a retry. */
  isError?: boolean;
  /** Retries a failed option read. */
  onRetry?: () => void;
  /** A retry is in flight; the failure row stays up with its busy retry. */
  isRetrying?: boolean;
  /** Names the failed read in place of the generic server failure title. */
  errorTitle?: string;
}>;

export function TriggerChoiceSheet({
  visible,
  title,
  options,
  selected,
  onSelect,
  onClose,
  isLoading = false,
  isError = false,
  onRetry,
  isRetrying = false,
  errorTitle,
}: TriggerChoiceSheetProps) {
  const { t } = useTranslation();
  const bottomPadding = useDetailScreenBottomPadding();
  let body: ReactNode = null;
  if (isError) {
    body = (
      <QueryError
        variant="server"
        placement="top"
        compact
        title={errorTitle}
        onRetry={onRetry}
        isRetrying={isRetrying}
      />
    );
  } else if (isLoading) {
    body = (
      <RowGroup>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} />
        ))}
      </RowGroup>
    );
  } else {
    body = (
      <RowGroup>
        {options.map(option => (
          <ChoiceRow
            key={option.value ?? '__default__'}
            label={option.label}
            description={option.description}
            selected={option.value === selected}
            onPress={() => {
              onSelect(option.value);
              onClose();
            }}
          />
        ))}
      </RowGroup>
    );
  }
  return (
    <SessionPageSheet visible={visible} onClose={onClose}>
      <SheetHeader
        title={title}
        onDone={onClose}
        doneLabel={t('common.done')}
        topInset="ios-page-sheet"
      />
      <ScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        contentContainerStyle={{ paddingBottom: bottomPadding }}
        showsVerticalScrollIndicator={false}
      >
        {body}
      </ScrollView>
    </SessionPageSheet>
  );
}
