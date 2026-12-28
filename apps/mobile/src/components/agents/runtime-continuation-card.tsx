import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { RefreshCw } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import { type RuntimeContinuation, type RuntimeContinuationReason } from './runtime-continuation';

const REASON_KEYS = {
  interrupted: 'agentChat.transcriptCards.continuationInterrupted',
  restarted: 'agentChat.transcriptCards.continuationRestarted',
  'output-limit': 'agentChat.transcriptCards.continuationOutputLimit',
} satisfies Record<RuntimeContinuationReason, string>;

/**
 * Neutral status card for a synthetic runtime continuation prompt. It replaces
 * the fake user bubble with the interruption, restart, or output-limit reason.
 */
export function RuntimeContinuationCard({
  continuation,
}: Readonly<{ continuation: RuntimeContinuation }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();

  return (
    <Card padding="none" className="w-full">
      <View className="flex-row items-center gap-2 p-4">
        <RefreshCw size={16} color={colors.mutedForeground} />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-sm font-medium">
            {t('agentChat.transcriptCards.continuedAutomatically')}
          </Text>
          <Text variant="muted" className="text-sm">
            {t(REASON_KEYS[continuation.reason])}
          </Text>
        </View>
      </View>
    </Card>
  );
}
