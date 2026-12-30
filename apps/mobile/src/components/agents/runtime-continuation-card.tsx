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
  'output-limit': 'agentChat.runtimeContinuation.output-limit',
} satisfies Record<RuntimeContinuationReason, string>;

type RuntimeContinuationCardProps = {
  continuation: RuntimeContinuation;
};

/**
 * Transcript card for a runtime-initiated continuation: a synthetic prompt the
 * runtime inserted to resume a turn after an interruption, restart, or output
 * limit. The prompt itself is transport wording, so the card states the reason
 * in localized copy instead of rendering the raw text as a user message.
 */
export function RuntimeContinuationCard({ continuation }: Readonly<RuntimeContinuationCardProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();

  return (
    <Card className="w-full">
      <View className="flex-row items-center gap-2">
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <RefreshCw size={16} color={colors.mutedForeground} />
        </View>
        <Text className="min-w-0 flex-1 text-sm font-medium">
          {t('agentChat.runtimeContinuation.title')}
        </Text>
      </View>
      <Text variant="muted" className="min-w-0">
        {t(REASON_DESCRIPTION_KEYS[continuation.reason])}
      </Text>
    </Card>
  );
}
