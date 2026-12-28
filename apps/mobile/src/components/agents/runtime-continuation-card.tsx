import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { RefreshCw } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import { type RuntimeContinuation, type RuntimeContinuationReason } from './runtime-continuation';

const REASON_DESCRIPTION_KEYS = {
  interrupted: 'agentChat.runtimeContinuation.interrupted',
  restarted: 'agentChat.runtimeContinuation.restarted',
  'output-limit': 'agentChat.runtimeContinuation.outputLimit',
} as const satisfies Record<RuntimeContinuationReason, string>;

/**
 * Transcript notice for a synthetic runtime continuation prompt. It replaces
 * the user bubble so the raw machine prompt is never rendered as the person's
 * message.
 */
export function RuntimeContinuationCard({
  continuation,
}: Readonly<{ continuation: RuntimeContinuation }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();

  return (
    <Card padding="none" className="w-full">
      <View className="flex-row items-start gap-2 p-4">
        <View
          className="shrink-0"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <RefreshCw size={16} color={colors.mutedForeground} />
        </View>
        <View className="min-w-0 flex-1 gap-1">
          <Text className="text-sm font-medium">{t('agentChat.runtimeContinuation.title')}</Text>
          <Text variant="muted">{t(REASON_DESCRIPTION_KEYS[continuation.reason])}</Text>
        </View>
      </View>
    </Card>
  );
}
