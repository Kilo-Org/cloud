import {
  canManageOrganization,
  canManageOrganizationBilling,
  isOrganizationGroupsEnabled,
} from '@kilocode/app-shared/organizations';
import { useRouter } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { Plus, Users } from '@/components/ui/icons';

import { EmptyState, StateAction } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { selectOrgListErrorView } from '@/components/organization/org-list-error-view';
import { OrgRecordRow } from '@/components/organization/org-record-row';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Card } from '@/components/ui/card';
import { IconButton } from '@/components/ui/icon-button';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { formatNumber } from '@/lib/format';
import { useOrgGroups } from '@/lib/hooks/use-org-groups-queries';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const GROUP_FORM_PATH = '/(app)/(tabs)/(3_profile)/organization/group-form' as const;
const POLICY_PATH = '/(app)/(tabs)/(3_profile)/organization/group-model-access-policy' as const;

function GroupsSkeleton() {
  return (
    <Card>
      <Skeleton className="h-4 w-32 rounded bg-muted-soft" />
      <Skeleton className="h-3 w-24 rounded bg-muted-soft" />
    </Card>
  );
}

/**
 * The organization's groups.
 *
 * The web page redirects every plan below Enterprise, so the row and this screen
 * are Enterprise-only. A manager — an owner, admin or billing manager — sees every
 * group: an owner or admin opens it to change it, while a billing manager opens
 * its read-only model-access policy. A plain member sees the groups their own
 * policies come from, read-only. Deleting lives in the group's form, so the list
 * carries no per-row actions.
 */
export function OrganizationGroupsScreen() {
  const router = useRouter();
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const enterprise = isOrganizationGroupsEnabled(org?.plan);
  const groupsQuery = useOrgGroups(organizationId, enterprise);
  const canManage = canManageOrganization(role);
  const canReadPolicy = canManage || canManageOrganizationBilling(role);

  const openGroupForm = (groupId?: string) => {
    router.push({
      pathname: GROUP_FORM_PATH,
      params: groupId === undefined ? {} : { groupId },
    });
  };

  const openGroupPolicy = (groupId: string) => {
    router.push({
      pathname: POLICY_PATH,
      params: { groupId },
    });
  };

  const openDefaultModelAccess = () => {
    router.push({ pathname: POLICY_PATH });
  };

  const groupRowPress = (groupId: string) => {
    if (canManage) {
      return () => {
        openGroupForm(groupId);
      };
    }
    if (canReadPolicy) {
      return () => {
        openGroupPolicy(groupId);
      };
    }
    return undefined;
  };

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={t('organization.settingsOnWeb.groups')} />;
  }

  const data = groupsQuery.data;
  const managerGroups = data?.access === 'manager' ? data.groups : null;
  const memberGroups = data?.access === 'member' ? data.groups : null;
  const errorView = groupsQuery.isError ? selectOrgListErrorView(groupsQuery.error) : null;
  // A plan gate, a failed read, or an empty list is the whole surface; a member
  // view, a list, or the loading skeleton keeps the scroller. The skeleton is
  // pending with no data, so it is excluded from the empty-list test explicitly:
  // outside the scroller it would paint without the page gutter and the list
  // would then shift when it landed.
  const wholeSurface =
    !enterprise ||
    errorView !== null ||
    (!groupsQuery.isPending && memberGroups === null && managerGroups === null);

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
    body = <GroupsSkeleton />;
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
  } else if (managerGroups !== null) {
    body = (
      <>
        <Section label={t('organization.groups.defaultsSection')}>
          <RowGroup>
            <OrgRecordRow
              title={t('organization.groups.defaultsTitle')}
              description={t('organization.groups.defaultsDescription')}
              accessibilityLabel={t('organization.groups.defaultsTitle')}
              onPress={openDefaultModelAccess}
            />
          </RowGroup>
        </Section>
        {managerGroups.length === 0 ? (
          <EmptyState
            icon={Users}
            title={t('organization.groups.emptyTitle')}
            description={t('organization.groups.emptyDescription')}
            placement="top"
            inset="none"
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
        ) : (
          <Section label={t('organization.groups.listSection')}>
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
                  onPress={groupRowPress(group.id)}
                />
              ))}
            </RowGroup>
          </Section>
        )}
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
