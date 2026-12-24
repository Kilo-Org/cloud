import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { selectOrgListErrorView } from '@/components/organization/org-list-error-view';
import { ServiceAccountForm } from '@/components/organization/service-account-form';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrgServiceAccounts } from '@/lib/hooks/use-org-service-accounts-queries';
import { isMoneyRole, useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';

const SERVICE_ACCOUNTS_LIST_PATH =
  '/(app)/(tabs)/(3_profile)/organization/service-accounts' as const;

/**
 * One organization service account, created or edited. The web page and both
 * procedures admit only owners and admins on either plan, so a different role
 * reaching the route by deep link sees PermissionDenied instead of a form the
 * server would refuse.
 */
export function OrganizationServiceAccountFormScreen() {
  const { serviceAccountId } = useLocalSearchParams<{ serviceAccountId?: string }>();
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const canManage = canManageOrganization(role);
  const editing = serviceAccountId !== undefined;
  const accountsQuery = useOrgServiceAccounts(organizationId, canManage && editing);

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={t('organization.serviceAccounts.title')}
        backFallback={ORGANIZATION_HUB_PATH}
      />
    );
  }

  if (!canManage) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('organization.serviceAccounts.title')}
          backFallback={SERVICE_ACCOUNTS_LIST_PATH}
        />
        <PermissionDenied
          description={t('organization.serviceAccounts.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  if (editing && accountsQuery.isPending) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('organization.serviceAccounts.edit')}
          backFallback={SERVICE_ACCOUNTS_LIST_PATH}
        />
        <View className={SCREEN_BODY_CLASS}>
          <Skeleton className="h-11 rounded-lg" />
          <Skeleton className="h-20 rounded-lg" />
          <Skeleton className="h-11 rounded-lg" />
          <Skeleton className="h-11 rounded-lg" />
        </View>
      </View>
    );
  }

  if (editing && accountsQuery.isError) {
    const errorView = selectOrgListErrorView(accountsQuery.error);
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('organization.serviceAccounts.edit')}
          backFallback={SERVICE_ACCOUNTS_LIST_PATH}
        />
        <QueryError
          variant={errorView.variant}
          onRetry={errorView.showRetry ? () => void accountsQuery.refetch() : undefined}
          isRetrying={accountsQuery.isFetching}
        />
      </View>
    );
  }

  const account = editing
    ? accountsQuery.data?.find(candidate => candidate.id === serviceAccountId)
    : undefined;

  if (editing && account === undefined) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('organization.serviceAccounts.edit')}
          backFallback={SERVICE_ACCOUNTS_LIST_PATH}
        />
        <QueryError variant="not-found" message={t('organization.serviceAccounts.notFound')} />
      </View>
    );
  }

  return (
    <ServiceAccountForm
      key={account?.id ?? 'new'}
      organizationId={organizationId}
      canManageBilling={isMoneyRole(role)}
      account={account}
    />
  );
}
