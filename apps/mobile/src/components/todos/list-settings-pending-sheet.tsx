import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { PickerSheet } from '@/components/picker-sheet';
import { QueryError } from '@/components/query-error';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { useFormSheetHeaderTopInset } from '@/lib/navigation/sheet-header-top-inset';
import { cn } from '@/lib/utils';

import { TODO_SHEET_STATE_BODY_CLASS } from './todo-sheet-body';

/**
 * The list settings formSheet's stand-in while the saved list is still loading,
 * and its error state when the lists query fails.
 */
export function ListSettingsPendingSheet({
  eyebrow,
  isError,
  isFetching,
  isSuccess,
  onRetry,
  onDone,
}: Readonly<{
  eyebrow: string;
  isError: boolean;
  isFetching: boolean;
  isSuccess: boolean;
  onRetry: () => void;
  onDone: () => void;
}>) {
  const { t } = useTranslation();
  const headerTopInset = useFormSheetHeaderTopInset();
  return (
    <PickerSheet
      title={t('todos.listSettings.title')}
      eyebrow={eyebrow}
      onDone={onDone}
      scrollable={false}
      expired={isSuccess}
      topInset={headerTopInset}
    >
      {isError ? (
        <QueryError onRetry={onRetry} isRetrying={isFetching} placement="top" inset="gutter" />
      ) : (
        <View className={cn('items-center', TODO_SHEET_STATE_BODY_CLASS)}>
          <ActivityIndicator />
        </View>
      )}
    </PickerSheet>
  );
}
