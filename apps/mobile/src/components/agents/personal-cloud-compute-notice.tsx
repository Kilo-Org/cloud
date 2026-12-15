import { type inferRouterInputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ExternalBillingLink } from '@/components/organization/external-billing-link';
import { Text } from '@/components/ui/text';
import { useCanLinkExternalPurchase } from '@/lib/billing/external-purchase-link';
import { useTRPC } from '@/lib/trpc';

export type PersonalLaunchSandbox =
  inferRouterInputs<MobileRouter>['computeBilling']['personalLaunchBillingMode'];

/**
 * Tells a personal account that Kilo bills the compute of the sandbox its session would start in.
 * The wording follows the account's billing mode. Nothing is drawn for a sandbox Kilo does not
 * meter, or until the mode is known.
 */
export function PersonalCloudComputeNotice({ sandbox }: { sandbox: PersonalLaunchSandbox }) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const canLink = useCanLinkExternalPurchase();
  const query = useQuery({
    ...trpc.computeBilling.personalLaunchBillingMode.queryOptions(sandbox),
    retry: false,
  });
  const billingMode = query.data?.billingMode;
  if (!billingMode) {
    return null;
  }
  return (
    <View className="gap-2">
      <Text variant="muted">
        {billingMode === 'shadow'
          ? t('agentChat.newSession.personalCloudComputeRollout')
          : t('agentChat.newSession.personalCloudComputeBilled')}
      </Text>
      {canLink ? (
        <ExternalBillingLink
          url="https://kilo.ai/pricing#cloud-compute-pricing"
          label={t('agentChat.newSession.viewComputePricing')}
        />
      ) : null}
    </View>
  );
}
