import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';

/**
 * The screen-level warning tile the model access form shows when provider data
 * is missing, with the retry action that requests it again.
 */
export function ProviderDataNotice({
  message,
  retrying,
  onRetry,
}: Readonly<{
  message: string;
  retrying: boolean;
  onRetry: () => void;
}>) {
  const { t } = useTranslation();
  return (
    <View className="flex-row items-center gap-3 rounded-xl border border-warn-tile-border bg-warn-tile-bg px-3 py-2">
      <Text className="flex-1 text-foreground">{message}</Text>
      <Button variant="outline" size="sm" loading={retrying} onPress={onRetry}>
        <Text>{t('common.retry')}</Text>
      </Button>
    </View>
  );
}
