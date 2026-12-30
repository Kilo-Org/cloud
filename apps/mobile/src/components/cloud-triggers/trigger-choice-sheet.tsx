/**
 * One selection sheet for the trigger form's own pickers: the agent, the
 * sandbox, the environment and the profile.
 *
 * A list here is short (an organization's environments, profiles or sandbox
 * allocations), and the selection is a tap, so this is a full-window sheet with
 * the rows it has, not the searchable repository picker. It reuses the app's
 * `ChoiceRow`, so every row carries the radio state a screen reader announces.
 */

import { Portal } from '@rn-primitives/portal';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useDetailScreenBottomPadding } from '@/lib/screen-insets';

const SKELETON_ROW_COUNT = 4;

export type TriggerChoice = Readonly<{
  /** `null` is the sheet's "nothing chosen" row: no environment, no profile, Automatic. */
  value: string | null;
  label: string;
  description?: string;
  disabled?: boolean;
}>;

export type TriggerChoiceGroup = Readonly<{
  title?: string;
  label?: string;
  options: readonly TriggerChoice[];
}>;

type TriggerChoiceSheetProps = Readonly<{
  visible: boolean;
  title: string;
  options?: readonly TriggerChoice[];
  /** Provider-labelled groups rendered after the ungrouped choices. */
  groups?: readonly TriggerChoiceGroup[];
  /** Ungrouped choices rendered after the groups, such as an unavailable saved value. */
  trailingOptions?: readonly TriggerChoice[];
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

export function TriggerChoiceSheet({
  visible,
  title,
  options = [],
  groups = [],
  trailingOptions = [],
  selected,
  onSelect,
  onClose,
  isLoading = false,
  isError = false,
  onRetry,
}: TriggerChoiceSheetProps) {
  const { t } = useTranslation();
  const portalName = useId();
  const bottomPadding = useDetailScreenBottomPadding();
  const renderOption = (option: TriggerChoice, key: string) => (
    <ChoiceRow
      key={key}
      label={option.label}
      description={option.description}
      disabled={option.disabled}
      selected={option.value === selected}
      onPress={() => {
        if (option.disabled) {
          return false;
        }
        onSelect(option.value);
        onClose();
        return true;
      }}
    />
  );
  let body = (
    <View className="gap-4">
      {options.length > 0 ? (
        <RowGroup>
          {options.map(option => renderOption(option, option.value ?? '__default__'))}
        </RowGroup>
      ) : null}
      {groups.map(group => {
        const groupTitle = group.title ?? group.label ?? '';
        return (
          <Section key={groupTitle} label={groupTitle}>
            <RowGroup>
              {group.options.map(option =>
                renderOption(option, `${groupTitle}:${option.value ?? '__default__'}`)
              )}
            </RowGroup>
          </Section>
        );
      })}
      {trailingOptions.length > 0 ? (
        <RowGroup>
          {trailingOptions.map(option =>
            renderOption(option, `trailing:${option.value ?? '__default__'}`)
          )}
        </RowGroup>
      ) : null}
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
    // The native sheet host takes the window width; rendering it through the
    // app-root portal keeps it out of the form's padded scroll content, where
    // its absolute host would be offset by the page gutter.
    <Portal name={portalName}>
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
    </Portal>
  );
}
