import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';
import { Text } from '@/components/ui/text';

export function HostedFeatureUnavailable({
  title,
  children,
}: Readonly<{ title?: string; children?: ReactNode }> = {}) {
  const { t } = useTranslation();
  const unavailable = t('agentChat.modelSelector.unavailable');
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={title ?? unavailable} />
      {title === undefined ? null : <Text className="px-4 py-4">{unavailable}</Text>}
      {children}
    </View>
  );
}
