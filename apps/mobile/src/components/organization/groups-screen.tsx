import {
  canManageOrganization,
  canManageOrganizationBilling,
  isOrganizationGroupsEnabled,
} from '@kilocode/app-shared/organizations';
import { useRouter } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { Plus, SlidersHorizontal, Users } from '@/components/ui/icons';

import { EmptyState, StateAction } from '@/components/empty-state';
import {
  findModelAccessPolicy,
  groupModelAccessDraft,
  type OrgGroupModelAccessPolicy,
} from '@/components/organization/group-model-access-model';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { selectOrgListErrorView } from '@/components/organization/org-list-error-view';
import { OrgRecordRow } from '@/components/organization/org-record-row';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Card } from '@/components/ui/card';
import { ConfigureRow } from '@/components/ui/configure-row';
import { IconButton } from '@/components/ui/icon-button';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { formatNumber } from '@/lib/format';
import { useOrgGroupPolicySettings, useOrgGroups } from '@/lib/hooks/use-org-groups-queries';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const GROUP_FORM_PATH = '/(app)/(tabs)/(3_profile)/organization/group-form' as const;
const GROUP_DEFAULTS_PATH = '/(app)/(tabs)/(3_profile)/organization/group-defaults' as const;

function GroupsSkeleton() {
  return (
    <Card>
      <Skeleton className="h-4 w-32 rounded bg-muted-soft" />
      <Skeleton className="h-3 w-24 rounded bg-muted-soft" />
    </Card>
  );
}

type GroupDefaultsSectionProps = Readonly<{
  defaultPolicy: OrgGroupModelAccessPolicy | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isRetrying: boolean;
  onRetry?: () => void;
  onPress: () => void;
}>;

/**
 * The Defaults entry above the groups list. It stays visible to managers and
 * billing managers on Enterprise even when the organization has no groups yet.
 */
export function GroupDefaultsSection({
  defaultPolicy,
  isPending,
  isError,
  error,
  isRetrying,
  onRetry,
  onPress,
}: GroupDefaultsSectionProps) {
  const { t } = useTranslation();
  const draft = groupModelAccessDraft(defaultPolicy);
  let summary = t('organization.groups.modelAccessModeDefaultDefault');
  if (draft.mode === 'all') {
    summary = t('organization.groups.modelAccessModeAll');
  } else if (draft.mode === 'none') {
    summary = t('organization.groups.modelAccessModeNoneDefault');
  } else if (draft.mode === 'selected') {
    summary = t('organization.groups.modelAccessSelectedSummary');
  }
  let content: ReactNode = null;
  if (isPending) {
    content = (
      <RowGroup>
        <RowSkeleton tile subtitle />
      </RowGroup>
    );
  } else if (isError) {
    content = (
      <QueryError
        compact
        placement="static"
        variant={selectOrgListErrorView(error).variant}
        message={t('organizationModelAccess.loadError')}
        onRetry={onRetry}
        isRetrying={isRetrying}
      />
    );
  } else {
    content = (
      <RowGroup>
        <ConfigureRow
          icon={SlidersHorizontal}
          title={t('organization.groups.defaultModelAccess')}
          subtitle={summary}
          onPress={onPress}
        />
      </RowGroup>
    );
  }
  return <Section label={t('organization.groups.defaultModelAccess')}>{content}</Section>;
}

/**
 * The organization's groups.
 *
 * The web page redirects every plan below Enterprise, so the row and this screen
 * are Enterprise-only. A manager — an owner, admin or billing manager — sees every
 * group and opens one to change it, which the server allows an owner or admin; a
 * plain member sees the groups their own policies come from, read-only. Deleting
 * lives in the group's form, so the list carries no per-row actions.
 */
export function OrganizationGroupsScreen() {
  const router = useRouter();
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const enterprise = isOrganizationGroupsEnabled(org?.plan);
  const groupsQuery = useOrgGroups(organizationId, enterprise);
  const canManage = canManageOrganization(role);
  const canViewSettings = canManageOrganizationBilling(role);
  const settingsQuery = useOrgGroupPolicySettings(organizationId, enterprise && canViewSettings);

  const openGroupForm = (groupId?: string) => {
    router.push({
      pathname: GROUP_FORM_PATH,
      params: groupId === undefined ? {} : { groupId },
    });
  };

  const openDefaults = () => {
    router.push({ pathname: GROUP_DEFAULTS_PATH });
  };

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={t('organization.settingsOnWeb.groups')} />;
  }

  const data = groupsQuery.data;
  const managerGroups = data?.access === 'manager' ? data.groups : null;
  const memberGroups = data?.access === 'member' ? data.groups : null;
  const errorView = groupsQuery.isError ? selectOrgListErrorView(groupsQuery.error) : null;
  // A plan gate or a failed read owns the whole surface; the Defaults section,
  // a member view, a list, the empty-groups state and the loading skeleton keep
  // the scroller so the Defaults entry stays above them even with zero groups.
  const wholeSurface = !enterprise || errorView !== null;
  const defaultsSection =
    canViewSettings && enterprise ? (
      <GroupDefaultsSection
        defaultPolicy={findModelAccessPolicy(settingsQuery.data?.defaultPolicies)}
        isPending={settingsQuery.isPending}
        isError={settingsQuery.isError}
        error={settingsQuery.error}
        isRetrying={settingsQuery.isFetching}
        onRetry={
          settingsQuery.isError && selectOrgListErrorView(settingsQuery.error).showRetry
            ? () => void settingsQuery.refetch()
            : undefined
        }
        onPress={openDefaults}
      />
    ) : null;

  let body: ReactNode = null;
  if (!enterprise) {
    // One plan-gated presentation, shared with Kilo Pass and AI Guardrails: a
    // title, what the screen would show, and no action the app cannot take.
    body = (
      <EmptyState
        icon={Users}
        title={t('organizationModelAccess.enterpriseOnlyTitle')}
        description={t('organization.groups.enterpriseOnly')}
      />
    );
  } else if (groupsQuery.isPending) {
    body = (
      <>
        {defaultsSection}
        <GroupsSkeleton />
      </>
    );
  } else if (errorView) {
    body = (
      <QueryError
        variant={errorView.variant}
        onRetry={errorView.showRetry ? () => void groupsQuery.refetch() : undefined}
        isRetrying={groupsQuery.isFetching}
      />
    );
  } else if (memberGroups !== null) {
    body = (
      <Section label={t('organization.groups.memberViewTitle')}>
        {memberGroups.length === 0 ? (
          <Text variant="muted">{t('organization.groups.memberViewEmpty')}</Text>
        ) : (
          <RowGroup>
            {memberGroups.map(group => (
              <OrgRecordRow
                key={group.id}
                title={group.name}
                description={group.description ?? undefined}
              />
            ))}
          </RowGroup>
        )}
      </Section>
    );
  } else if (managerGroups === null || managerGroups.length === 0) {
    body = (
      <>
        {defaultsSection}
        <EmptyState
          placement="top"
          align="start"
          inset="none"
          icon={Users}
          title={t('organization.groups.emptyTitle')}
          description={t('organization.groups.emptyDescription')}
          action={
            canManage ? (
              <StateAction
                label={t('organization.groups.create')}
                icon={Plus}
                onPress={() => {
                  openGroupForm();
                }}
              />
            ) : undefined
          }
        />
      </>
    );
  } else {
    body = (
      <>
        {defaultsSection}
        <RowGroup>
          {managerGroups.map(group => (
            <OrgRecordRow
              key={group.id}
              title={group.name}
              meta={t('organization.groups.memberCount', {
                count: group.memberIds.length,
                displayCount: formatNumber(group.memberIds.length, i18n.language),
              })}
              description={group.description ?? undefined}
              accessibilityLabel={group.name}
              onPress={
                canManage
                  ? () => {
                      openGroupForm(group.id);
                    }
                  : undefined
              }
            />
          ))}
        </RowGroup>
      </>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('organization.settingsOnWeb.groups')}
        headerRight={
          enterprise && canManage ? (
            <IconButton
              accessibilityLabel={t('organization.groups.create')}
              onPress={() => {
                openGroupForm();
              }}
            >
              <Plus size={22} color={colors.foreground} />
            </IconButton>
          ) : undefined
        }
      />
      {wholeSurface ? (
        body
      ) : (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          {body}
        </TabScreenScrollView>
      )}
    </View>
  );
}
