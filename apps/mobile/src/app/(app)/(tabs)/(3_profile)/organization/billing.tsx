import { OrganizationBillingScreen } from '@/components/organization/billing-screen';
import { useOrganizationScopedRoute } from '@/lib/hooks/use-organization-scoped-route';

const BILLING_PATH = '/(app)/(tabs)/(3_profile)/organization/billing' as const;

export default function OrganizationBillingRoute() {
  // A refusal step carries the organization whose role it resolved, so the
  // screen reads its scope from the query. This is an in-app push, not a link
  // that re-scopes the account: the param is never persisted as the selection,
  // which keeps the account switcher's choice the only thing it writes.
  const { orgIdOverride, stale } = useOrganizationScopedRoute({ path: BILLING_PATH });
  if (stale) {
    return null;
  }
  return <OrganizationBillingScreen organizationIdOverride={orgIdOverride} />;
}
