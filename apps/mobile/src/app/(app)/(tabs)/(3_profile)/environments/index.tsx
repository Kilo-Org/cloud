import { useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { EnvironmentsListScreen } from '@/components/cloud-environments/environments-list-screen';
import { normalizeOrgQueryParam } from '@/lib/org-deep-link';

export default function EnvironmentsRoute() {
  const { org } = useLocalSearchParams<{ org?: string }>();
  const { i18n } = useTranslation();
  // Remount the screen when the applied language changes, the same way the
  // profile route does: the language round trip through an RTL language forces
  // two native reloads, and this restored scene can come back stale across one
  // until the user leaves and re-enters the screen.
  return (
    <EnvironmentsListScreen key={i18n.language} organizationId={normalizeOrgQueryParam(org)} />
  );
}
