import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ExternalBillingLink } from '@/components/organization/external-billing-link';
import { Text } from '@/components/ui/text';
import { useCanLinkExternalPurchase } from '@/lib/billing/external-purchase-link';

export function PersonalCloudComputeNotice() {
  const { t } = useTranslation();
  const canLink = useCanLinkExternalPurchase();
  return (
    <View className="gap-2">
      <Text variant="muted">{t('agentChat.newSession.personalCloudComputeBilling')}</Text>
      {canLink ? (
        <ExternalBillingLink
          url="https://kilo.ai/pricing#cloud-compute-pricing"
          label={t('agentChat.newSession.viewComputePricing')}
        />
      ) : null}
    </View>
  );
}
