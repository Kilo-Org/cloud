import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';

/** The triggers list's paging footer: next-page retry, loading row, or cap notice. */
export function TriggersListFooter({
  fetchingNextPage,
  nextPageFailed,
  capped,
  onRetry,
}: Readonly<{
  fetchingNextPage: boolean;
  nextPageFailed: boolean;
  capped: boolean;
  onRetry: () => void;
}>): ReactNode {
  const { t } = useTranslation();
  if (nextPageFailed) {
    return (
      <View className="items-center py-3">
        <Button variant="ghost" onPress={onRetry}>
          <Text>{t('common.retryLoadingMore')}</Text>
        </Button>
      </View>
    );
  }
  if (fetchingNextPage) {
    return (
      <View className="px-4 py-3">
        <RowSkeleton tile subtitle />
      </View>
    );
  }
  if (capped) {
    return (
      <View className="items-center px-4 py-3">
        <Text variant="muted" className="text-center text-xs">
          {t('cloudAgent.triggers.capped')}
        </Text>
      </View>
    );
  }
  return null;
}
