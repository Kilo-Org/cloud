import { OrganizationSeatSubscriptionScreen } from '@/components/organization/seat-subscription-screen';
import { SEAT_SUBSCRIPTION_PATH } from '@/components/organization/seat-subscription-model';
import { useOrganizationScopedRoute } from '@/lib/hooks/use-organization-scoped-route';

export default function OrganizationSeatSubscriptionRoute() {
  const { orgIdOverride, stale } = useOrganizationScopedRoute({ path: SEAT_SUBSCRIPTION_PATH });
  if (stale) {
    return null;
  }
  return <OrganizationSeatSubscriptionScreen organizationIdOverride={orgIdOverride} />;
}
