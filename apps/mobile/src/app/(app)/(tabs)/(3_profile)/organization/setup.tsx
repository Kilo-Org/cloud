import { OrganizationSetupScreen } from '@/components/organization/setup-screen';
import { useOrganizationScopedRoute } from '@/lib/hooks/use-organization-scoped-route';

const SETUP_PATH = '/(app)/(tabs)/(3_profile)/organization/setup' as const;

export default function OrganizationSetupRoute() {
  const { orgIdOverride, stale } = useOrganizationScopedRoute({ path: SETUP_PATH });
  if (stale) {
    return null;
  }
  return <OrganizationSetupScreen organizationIdOverride={orgIdOverride} />;
}
