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

type RuntimeContinuationCardProps = {
  continuation: RuntimeContinuation;
};

/**
 * Compact status card for an automatic runtime continuation. The card replaces
 * the raw synthetic prompt in the transcript and announces itself as one text
 * stop: the icon is decorative and the title plus reason are localized copy.
 */
export function RuntimeContinuationCard({ continuation }: Readonly<RuntimeContinuationCardProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const title = t('agentChat.runtimeContinuation.title');
  const reason = t(REASON_COPY_KEYS[continuation.reason]);

  return (
    <Card padding="none" className="w-full">
      <View
        className="flex-row items-center gap-3 px-4 py-3"
        accessible
        accessibilityRole="text"
        accessibilityLabel={[title, reason].join('. ')}
      >
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <RefreshCw size={16} color={colors.mutedForeground} />
        </View>
        <View className="min-w-0 flex-1">
          <Text className="text-sm font-medium text-foreground">{title}</Text>
          <Text variant="caption" className="mt-0.5">
            {reason}
          </Text>
        </View>
      </View>
    </Card>
  );
}
