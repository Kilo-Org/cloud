import { useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { EnvironmentsListScreen } from '@/components/cloud-environments/environments-list-screen';
import { normalizeOrgQueryParam } from '@/lib/org-deep-link';

export default function EnvironmentsRoute() {
  const { org } = useLocalSearchParams<{ org?: string }>();
  const { i18n } = useTranslation();
  return (
    <EnvironmentsListScreen key={i18n.language} organizationId={normalizeOrgQueryParam(org)} />
  );
}
