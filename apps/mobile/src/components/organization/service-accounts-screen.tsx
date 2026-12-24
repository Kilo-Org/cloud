/* eslint-disable max-lines -- the screen's list presentation owns all five states and the row geometry */
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { type Href, useRouter } from 'expo-router';
import { type ReactNode, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { selectOrgListErrorView } from '@/components/organization/org-list-error-view';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Bot, Plus } from '@/components/ui/icons';
import { IconButton } from '@/components/ui/icon-button';
import { KvRow } from '@/components/ui/kv-row';
import { RefreshControl } from '@/components/ui/refresh-control';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatPrefixedMoney } from '@/lib/format';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import {
  type OrgServiceAccount,
  useOrgServiceAccounts,
} from '@/lib/hooks/use-org-service-accounts-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';

const SERVICE_ACCOUNT_FORM_PATH =
  '/(app)/(tabs)/(3_profile)/organization/service-account-form' as const;

export type ServiceAccountsViewState =
  | 'loading'
  | 'empty'
  | 'happy'
  | 'error'
  | 'permission-denied';

type ServiceAccountsListViewProps = Readonly<{
  state: ServiceAccountsViewState;
  accounts?: readonly OrgServiceAccount[];
  error?: unknown;
  isRetrying?: boolean;
  refreshing?: boolean;
  onRetry?: () => void;
  onRefresh?: () => void;
  onCreate?: () => void;
  onOpen?: (serviceAccountId: string) => void;
}>;

/** The status pill beside a service account's name. */
function ServiceAccountStatusBadge({ status }: Readonly<{ status: OrgServiceAccount['status'] }>) {
  const { t } = useTranslation();
  const active = status === 'active';
  return (
    <View
      className={
        active
          ? 'rounded-full bg-good-tile-bg px-2 py-0.5'
          : 'rounded-full bg-neutral-200 px-2 py-0.5 dark:bg-neutral-700'
      }
    >
      <Text variant="caption" className={active ? 'font-semibold text-good' : 'font-semibold'}>
        {active ? t('kiloPass.statusActive') : t('organization.serviceAccounts.statusSuspended')}
      </Text>
    </View>
  );
}

function ServiceAccountsSkeleton() {
  return (
    <View className="gap-6">
      {[0, 1].map(index => (
        <RowGroup key={index}>
          <RowSkeleton lines={3} trailingControl />
          <RowSkeleton />
          <RowSkeleton />
        </RowGroup>
      ))}
    </View>
  );
}

/**
 * The Service Accounts screen's presentation: the loading, empty, error,
 * permission-denied and happy states, driven directly by tests and the design
 * gate fixture.
 */
export function ServiceAccountsListView({
  state,
  accounts = [],
  error,
  isRetrying = false,
  refreshing = false,
  onRetry,
  onRefresh,
  onCreate,
  onOpen,
}: ServiceAccountsListViewProps) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const allowed = state !== 'permission-denied';
  const refreshControl = onRefresh ? (
    <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
  ) : undefined;

  let body: ReactNode = null;
  if (state === 'permission-denied') {
    body = (
      <PermissionDenied
        description={t('organization.serviceAccounts.permissionDenied')}
        showBack={false}
      />
    );
  } else if (state === 'error') {
    const errorView = selectOrgListErrorView(error);
    body = (
      <QueryError
        variant={errorView.variant}
        onRetry={errorView.showRetry ? onRetry : undefined}
        isRetrying={isRetrying}
      />
    );
  } else if (state === 'empty') {
    body = (
      <EmptyState
        icon={Bot}
        title={t('organization.serviceAccounts.emptyTitle')}
        description={t('organization.serviceAccounts.emptyDescription')}
      />
    );
  } else if (state === 'loading') {
    body = (
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
        refreshControl={refreshControl}
      >
        <ServiceAccountsSkeleton />
      </TabScreenScrollView>
    );
  } else {
    body = (
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
        refreshControl={refreshControl}
      >
        {accounts.map(account => {
          const active = account.status === 'active';
          const statusLabel = active
            ? t('kiloPass.statusActive')
            : t('organization.serviceAccounts.statusSuspended');
          const open = onOpen
            ? () => {
                onOpen(account.id);
              }
            : undefined;
          const spendValue = (spentUsd: number, limitUsd: number | null): string => {
            const spent = isolateLtrBidiText(formatPrefixedMoney(spentUsd, i18n.language));
            if (limitUsd === null) {
              return t('organization.serviceAccounts.spendUnlimited', { spent });
            }
            return t('organization.serviceAccounts.spendWithLimit', {
              spent,
              limit: isolateLtrBidiText(formatPrefixedMoney(limitUsd, i18n.language)),
            });
          };
          const dailyValue = spendValue(account.dailyUsageUsd, account.dailyLimitUsd);
          const monthlyValue = spendValue(account.monthlyUsageUsd, account.monthlyLimitUsd);
          return (
            <RowGroup key={account.id}>
              <RowFrame
                title={account.name}
                titleBadge={<ServiceAccountStatusBadge status={account.status} />}
                subtitle={
                  account.description ? { text: account.description, numberOfLines: 2 } : undefined
                }
                secondSubtitle={{
                  text: account.kiloUserId,
                  face: 'mono',
                  ellipsizeMode: 'middle',
                  numberOfLines: 1,
                }}
                trailing={{ kind: 'chevron' }}
                onPress={open}
                accessibilityLabel={t('organization.serviceAccounts.rowA11y', {
                  name: account.name,
                  status: statusLabel,
                })}
              />
              <KvRow
                label={t('organization.serviceAccounts.dailySpend')}
                value={dailyValue}
                valueFace="numeric"
                onPress={open}
                accessibilityLabel={t('organization.serviceAccounts.spendA11y', {
                  label: t('organization.serviceAccounts.dailySpend'),
                  value: dailyValue,
                })}
              />
              <KvRow
                label={t('organization.serviceAccounts.monthlySpend')}
                value={monthlyValue}
                valueFace="numeric"
                onPress={open}
                accessibilityLabel={t('organization.serviceAccounts.spendA11y', {
                  label: t('organization.serviceAccounts.monthlySpend'),
                  value: monthlyValue,
                })}
              />
            </RowGroup>
          );
        })}
      </TabScreenScrollView>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('organization.serviceAccounts.title')}
        backFallback={ORGANIZATION_HUB_PATH}
        headerRight={
          allowed && onCreate ? (
            <IconButton
              accessibilityLabel={t('organization.serviceAccounts.create')}
              onPress={onCreate}
            >
              <Plus size={22} color={colors.foreground} />
            </IconButton>
          ) : undefined
        }
      />
      {body}
    </View>
  );
}

export function ServiceAccountsScreen() {
  const router = useRouter();
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const canManage = canManageOrganization(role);
  const query = useOrgServiceAccounts(organizationId, canManage);
  const [refreshing, onRefresh] = useManualRefresh(query.refetch, t('common.couldNotRefresh'));

  const openForm = useCallback(
    (serviceAccountId?: string) => {
      if (serviceAccountId === undefined) {
        router.push(SERVICE_ACCOUNT_FORM_PATH as Href);
        return;
      }
      router.push({
        pathname: SERVICE_ACCOUNT_FORM_PATH,
        params: { serviceAccountId },
      });
    },
    [router]
  );

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={t('organization.serviceAccounts.title')}
        backFallback={ORGANIZATION_HUB_PATH}
      />
    );
  }

  if (!canManage) {
    return <ServiceAccountsListView state="permission-denied" />;
  }

  const accounts = query.data;
  let state: ServiceAccountsViewState = 'empty';
  if (query.isPending) {
    state = 'loading';
  } else if (query.isError && accounts === undefined) {
    state = 'error';
  } else if (accounts === undefined || accounts.length === 0) {
    state = 'empty';
  } else {
    state = 'happy';
  }

  return (
    <ServiceAccountsListView
      state={state}
      accounts={accounts ?? []}
      error={query.error}
      isRetrying={query.isFetching}
      refreshing={refreshing}
      onRetry={() => void query.refetch()}
      onRefresh={onRefresh}
      onCreate={() => {
        openForm();
      }}
      onOpen={serviceAccountId => {
        openForm(serviceAccountId);
      }}
    />
  );
}
