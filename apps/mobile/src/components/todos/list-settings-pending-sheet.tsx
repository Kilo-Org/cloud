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
 * its error state when the lists or membership query fails, and its
 * access-denied state when the route's scope is not the caller's membership.
 */
export function ListSettingsPendingSheet({
  title,
  eyebrow,
  denied = false,
  isError,
  isFetching,
  isSuccess,
  onRetry,
  onDone,
}: Readonly<{
  title?: string;
  eyebrow?: string;
  denied?: boolean;
  isError: boolean;
  isFetching: boolean;
  isSuccess: boolean;
  onRetry: () => void;
  onDone: () => void;
}>) {
  const { t } = useTranslation();
  const headerTopInset = useFormSheetHeaderTopInset();
  let body = (
    <View className={cn('items-center', TODO_SHEET_STATE_BODY_CLASS)}>
      <ActivityIndicator />
    </View>
  );
  if (denied) {
    body = <QueryError variant="permission" placement="top" inset="gutter" />;
  } else if (isError) {
    body = <QueryError onRetry={onRetry} isRetrying={isFetching} placement="top" inset="gutter" />;
  }
  return (
    <PickerSheet
      title={title ?? t('todos.listSettings.title')}
      eyebrow={eyebrow}
      onDone={onDone}
      scrollable={false}
      expired={isSuccess}
      topInset={headerTopInset}
    >
      {body}
    </PickerSheet>
  );
}
