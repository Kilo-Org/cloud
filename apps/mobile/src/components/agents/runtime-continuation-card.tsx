import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { RefreshCw } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import { type RuntimeContinuation, type RuntimeContinuationReason } from './runtime-continuation';

const REASON_KEYS = {
  interrupted: 'agentChat.runtimeContinuation.interrupted',
  restarted: 'agentChat.runtimeContinuation.restarted',
  'output-limit': 'agentChat.runtimeContinuation.outputLimit',
} satisfies Record<RuntimeContinuationReason, string>;

export function RuntimeContinuationCard({
  continuation,
}: Readonly<{ continuation: RuntimeContinuation }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  return (
    <Card padding="none" className="w-full">
      <View className="gap-1 p-4">
        <View className="flex-row items-center gap-2">
          <RefreshCw size={16} color={colors.mutedForeground} />
          <Text className="min-w-0 flex-1 text-sm">{t('agentChat.runtimeContinuation.title')}</Text>
        </View>
        <Text variant="muted" className="min-w-0">
          {t(REASON_KEYS[continuation.reason])}
        </Text>
      </View>
    </Card>
  );
}
