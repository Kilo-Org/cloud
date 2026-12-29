/**
 * One selection sheet for the trigger form's own pickers: the agent, the
 * environment and the profile.
 *
 * A list here is short (an organization's environments or profiles), and the
 * selection is a tap, so this is a full-window sheet with the rows it has, not
 * the searchable repository picker. It reuses the app's `ChoiceRow`, so every row
 * carries the radio state a screen reader announces.
 */

import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Inbox } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useDetailScreenBottomPadding } from '@/lib/screen-insets';

const SKELETON_ROW_COUNT = 4;

export type TriggerChoice = Readonly<{
  /** `null` is the sheet's "nothing chosen" row: no environment, no profile. */
  value: string | null;
  label: string;
  description?: string;
}>;

export type TriggerChoiceSection = Readonly<{
  title: string;
  options: readonly TriggerChoice[];
}>;

type TriggerChoiceSheetProps = Readonly<{
  visible: boolean;
  title: string;
  /** The rows shown before any provider sections. */
  options: readonly TriggerChoice[];
  /** Optional titled groups of rows, such as the sandbox provider choices. */
  sections?: readonly TriggerChoiceSection[];
  /** Copy shown when the list loaded successfully but offers no choices. */
  emptyMessage?: string;
  selected: string | null;
  onSelect: (value: string | null) => void;
  onClose: () => void;
  /** The lazy list behind the sheet's extra choices is still loading. */
  isLoading?: boolean;
  /** The lazy list behind the sheet's extra choices failed to load. */
  isError?: boolean;
  /** Retries the failed lazy list read. */
  onRetry?: () => void;
}>;

function ChoiceRows({
  options,
  selected,
  onSelect,
  onClose,
  keyPrefix,
}: Readonly<{
  options: readonly TriggerChoice[];
  selected: string | null;
  onSelect: (value: string | null) => void;
  onClose: () => void;
  keyPrefix: string;
}>) {
  return (
    <RowGroup>
      {options.map(option => (
        <ChoiceRow
          key={`${keyPrefix}:${option.value ?? '__default__'}`}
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

export function TriggerChoiceSheet({
  visible,
  title,
  options,
  sections = [],
  emptyMessage,
  selected,
  onSelect,
  onClose,
  isLoading = false,
  isError = false,
  onRetry,
}: TriggerChoiceSheetProps) {
  const { t } = useTranslation();
  const bottomPadding = useDetailScreenBottomPadding();
  let body = (
    <View className="gap-3">
      {options.length > 0 ? (
        <ChoiceRows
          options={options}
          selected={selected}
          onSelect={onSelect}
          onClose={onClose}
          keyPrefix="options"
        />
      ) : null}
      {sections.map(section => (
        <View key={section.title} className="gap-1">
          <Text variant="caption">{section.title}</Text>
          <ChoiceRows
            options={section.options}
            selected={selected}
            onSelect={onSelect}
            onClose={onClose}
            keyPrefix={section.title}
          />
        </View>
      ))}
      {emptyMessage === undefined ? null : (
        <EmptyState
          placement="top"
          icon={Inbox}
          title={emptyMessage}
          titleClassName="text-sm font-normal text-muted-foreground"
        />
      )}
    </View>
  );
  if (isLoading) {
    body = (
      <RowGroup>
        {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
          <RowSkeleton key={index} subtitle />
        ))}
      </RowGroup>
    );
  } else if (isError) {
    body = (
      <QueryError
        placement="top"
        variant="server"
        title={t('common.couldNotLoad')}
        onRetry={onRetry}
      />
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
