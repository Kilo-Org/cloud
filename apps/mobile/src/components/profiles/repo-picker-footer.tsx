import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { StateAction } from '@/components/empty-state';
import { RotateCcw } from '@/components/ui/icons';
import { RowSkeleton } from '@/components/ui/row-skeleton';

/** Content-shaped rows in the same slot and height as a loaded repo row. */
export function RepoPickerSkeleton() {
  return (
    <View className="gap-1">
      {[0, 1, 2, 3].map(index => (
        <RowSkeleton key={index} />
      ))}
    </View>
  );
}

/** Footer for the server-paged list: loading rows, a next-page Retry, or nothing. */
export function RepoPickerListFooter({
  isLoadingMore,
  isFetchNextPageError,
  onRetryLoadMore,
}: Readonly<{
  isLoadingMore: boolean;
  isFetchNextPageError: boolean;
  onRetryLoadMore: () => void;
}>) {
  const { t } = useTranslation();
  if (isLoadingMore) {
    return <RowSkeleton />;
  }
  if (!isFetchNextPageError) {
    return null;
  }
  return (
    <View className="items-center py-3">
      <StateAction
        label={t('common.retryLoadingMore')}
        icon={RotateCcw}
        emphasis="quiet"
        onPress={onRetryLoadMore}
      />
    </View>
  );
}
