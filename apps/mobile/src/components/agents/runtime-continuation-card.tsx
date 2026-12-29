import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { RefreshCw } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import { type RuntimeContinuation, type RuntimeContinuationReason } from './runtime-continuation';

const REASON_COPY_KEYS = {
  interrupted: 'agentChat.runtimeContinuation.interrupted',
  restarted: 'agentChat.runtimeContinuation.restarted',
  'output-limit': 'agentChat.runtimeContinuation.outputLimit',
} satisfies Record<RuntimeContinuationReason, string>;

/**
 * Compact transcript status row for a turn the kilo2 runtime continued on its
 * own after an interruption, server restart, or output token limit.
 */
export function RuntimeContinuationCard({
  continuation,
}: Readonly<{ continuation: RuntimeContinuation }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();

  return (
    <Card padding="none" className="w-full">
      <View className="flex-row items-start gap-2 p-3">
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="shrink-0"
        >
          <RefreshCw size={14} color={colors.mutedForeground} />
        </View>
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-sm">{t('agentChat.runtimeContinuation.title')}</Text>
          <Text variant="caption">{t(REASON_COPY_KEYS[continuation.reason])}</Text>
        </View>
      </View>
    </Card>
  );
}
