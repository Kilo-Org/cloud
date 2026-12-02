import { useTranslation } from 'react-i18next';

import { HostedFeatureUnavailable } from '@/components/hosted-feature-unavailable';

export function PasskeysScreen() {
  const { t } = useTranslation();
  return <HostedFeatureUnavailable title={t('profile.passkeysTitle')} />;
}
