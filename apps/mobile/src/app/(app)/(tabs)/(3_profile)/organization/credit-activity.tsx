import { OrganizationCreditActivityScreen } from '@/components/organization/credit-activity-screen';
import { useOrganizationScopedRoute } from '@/lib/hooks/use-organization-scoped-route';

/** The path that re-opens this screen above the organization hub. */
const CREDIT_ACTIVITY_PATH = '/(app)/(tabs)/(3_profile)/organization/credit-activity';

export default function OrganizationCreditActivityRoute() {
  // A link that names an organization selects it (`credit-activity-screen.tsx`),
  // so it is a scope the reader asked for and keeps its own account; the plain
  // route belongs to the account it was opened under.
  const { stale } = useOrganizationScopedRoute({ path: CREDIT_ACTIVITY_PATH });
  if (stale) {
    return null;
  }
  return <OrganizationCreditActivityScreen />;
}
