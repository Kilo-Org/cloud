import { useTranslation } from 'react-i18next';

import { ScopedBitbucketIntegrationScreen } from '@/components/integrations/bitbucket-integration-container';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';

export { BitbucketIntegrationView } from '@/components/integrations/bitbucket-integration-view';
export type { BitbucketIntegrationViewState } from '@/lib/integrations/bitbucket-details';

export function BitbucketIntegrationScreen({
  organizationId,
  scope,
}: Readonly<{ organizationId?: string; scope?: string }>) {
  const { t } = useTranslation();
  const resolvedOrganizationId = organizationId ?? scope;
  const boundary = useOrgBoundary(resolvedOrganizationId);
  if (resolvedOrganizationId === undefined || boundary.isResolving || boundary.org == null) {
    return (
      <OrganizationBoundary
        title={t('integrations.bitbucket.title')}
        backFallback={PROFILE_TAB_HREF}
        organizationIdOverride={resolvedOrganizationId}
      />
    );
  }
  return (
    <ScopedBitbucketIntegrationScreen
      scope={resolvedOrganizationId}
      organizationName={boundary.org.organizationName}
    />
  );
}
