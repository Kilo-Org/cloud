import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { Info } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { UNDER_COPY_ACTION_BOX_CLASS, UNDER_COPY_ACTION_HIT_SLOP } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatPrefixedMoney, formatPrefixedUsd } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

const ICON_SIZE = 16;

export type NewSessionEligibilityNoticeProps = Readonly<{
  /** The account or organization member's settled balance in dollars. */
  balance: number;
  /** The shared Cloud Agent minimum balance in dollars. */
  minimumBalance: number;
  /** Opens the native credits screen; the notice owns no second action. */
  onAddCredits: () => void;
}>;

/**
 * The Cloud Agent limited-access notice. The info tile holds the balance,
 * minimum-balance guidance and free/BYOK availability, with one Add credits
 * action leading to the native credits screen. Body copy stays on foreground
 * ink so it keeps contrast on the info tint in both schemes.
 */
export function NewSessionEligibilityNotice({
  balance,
  minimumBalance,
  onAddCredits,
}: NewSessionEligibilityNoticeProps) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const formattedBalance = isolateLtrBidiText(formatPrefixedMoney(balance, i18n.language));
  const formattedMinimum = isolateLtrBidiText(
    formatPrefixedUsd(minimumBalance, i18n.language, {
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    })
  );
  const actionLabel = t('addCredits.cta');

  return (
    <View className="flex-row items-start gap-2 rounded-lg border border-info-tile-border bg-info-tile-bg px-3 py-2.5">
      <View className="pt-0.5">
        <Info size={ICON_SIZE} color={colors.info} />
      </View>
      <View className="min-w-0 flex-1 gap-2">
        <View className="gap-1">
          <Text className="text-sm font-semibold text-foreground">
            {t('agentChat.newSession.eligibilityLimitedTitle')}
          </Text>
          <Text className="text-sm text-foreground">
            {t('agentChat.newSession.eligibilityLimitedDescription', {
              balance: formattedBalance,
              minimum: formattedMinimum,
            })}
          </Text>
        </View>
        <Pressable
          onPress={onAddCredits}
          accessibilityRole="button"
          accessibilityLabel={actionLabel}
          hitSlop={UNDER_COPY_ACTION_HIT_SLOP}
          className={cn(
            'justify-center self-start rounded-md active:opacity-70',
            UNDER_COPY_ACTION_BOX_CLASS
          )}
        >
          <View className="self-start border-b border-primary">
            <Text className="text-sm font-semibold text-primary">{actionLabel}</Text>
          </View>
        </Pressable>
      </View>
    </View>
  );
}
