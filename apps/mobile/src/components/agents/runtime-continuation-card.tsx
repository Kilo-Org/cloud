import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { RefreshCw } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import { type RuntimeContinuation, type RuntimeContinuationReason } from './runtime-continuation';

const REASON_KEYS = {
  interrupted: 'agentChat.transcriptCards.runtimeContinuation.interrupted',
  restarted: 'agentChat.transcriptCards.runtimeContinuation.restarted',
  'output-limit': 'agentChat.transcriptCards.runtimeContinuation.outputLimit',
} satisfies Record<RuntimeContinuationReason, string>;

/**
 * Compact status card for a synthetic runtime continuation prompt. The prompt
 * is machine-generated at an interruption, restart, or output-limit boundary,
 * so the transcript avoids painting it as a fake user bubble.
 */
export function RuntimeContinuationCard({
  continuation,
}: Readonly<{ continuation: RuntimeContinuation }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  return (
    <Card className="w-full">
      <View className="flex-row items-center gap-2">
        <RefreshCw size={16} color={colors.mutedForeground} />
        <Text className="min-w-0 flex-1 text-sm font-medium">
          {t('agentChat.transcriptCards.runtimeContinuation.title')}
        </Text>
      </View>
      <Text variant="muted">{t(REASON_KEYS[continuation.reason])}</Text>
    </Card>
  );
}
