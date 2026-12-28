import { OrgKiloPassDetailScreen } from '@/components/organization/org-kilo-pass-detail-screen';
import { useOrganizationScopedRoute } from '@/lib/hooks/use-organization-scoped-route';

const KILO_PASS_PATH = '/(app)/(tabs)/(3_profile)/organization/kilo-pass' as const;

export default function OrganizationKiloPassRoute() {
  const { orgIdOverride, stale } = useOrganizationScopedRoute({ path: KILO_PASS_PATH });
  if (stale) {
    return null;
  }
  return <OrgKiloPassDetailScreen organizationIdOverride={orgIdOverride} />;
}
