import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Text } from '@/components/ui/text';
import {
  countryDisplayName,
  type ProviderPolicyBadge,
  providerPolicyBadgeLabelKey,
  providerPolicyBadges,
  type ProviderPolicySummary,
} from '@/lib/organization/provider-filters';
import { cn } from '@/lib/utils';

const BADGE_STYLES = {
  noTraining: {
    container: 'border-good-tile-border bg-good-tile-bg',
    text: 'text-good',
  },
  zdr: {
    container: 'border-good-tile-border bg-good-tile-bg',
    text: 'text-good',
  },
  safetyOnly: {
    container: 'border-warn-tile-border bg-warn-tile-bg',
    text: 'text-warn',
  },
  byokRequired: {
    container: 'border-info-tile-border bg-info-tile-bg',
    text: 'text-info',
  },
} as const satisfies Record<ProviderPolicyBadge, { container: string; text: string }>;

/** The provider row's policy and BYOK badges plus its headquarters name. */
export function ProviderPolicyBadges({
  metadata,
  loading = false,
}: Readonly<{ metadata?: ProviderPolicySummary; loading?: boolean }>) {
  const { t, i18n } = useTranslation();
  if (metadata === undefined) {
    if (!loading) {
      return null;
    }
    return (
      <View
        testID="provider-policy-badges-loading"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="mt-1 flex-row items-center gap-1.5"
      >
        <View className="h-5 w-24 rounded-full bg-muted-soft" />
      </View>
    );
  }
  const badges = providerPolicyBadges(metadata);
  const headquarters =
    metadata.headquarters === undefined
      ? undefined
      : countryDisplayName(metadata.headquarters, i18n.language);
  if (badges.length === 0 && headquarters === undefined) {
    return null;
  }
  return (
    <View className="mt-1 flex-row flex-wrap items-center gap-1.5">
      {badges.map(badge => {
        const style = BADGE_STYLES[badge];
        return (
          <View key={badge} className={cn('rounded-full border px-2 py-0.5', style.container)}>
            <Text variant="caption" className={cn('font-medium', style.text)}>
              {t(providerPolicyBadgeLabelKey(badge))}
            </Text>
          </View>
        );
      })}
      {headquarters === undefined ? null : (
        <Text variant="caption" numberOfLines={1}>
          {headquarters}
        </Text>
      )}
    </View>
  );
}
