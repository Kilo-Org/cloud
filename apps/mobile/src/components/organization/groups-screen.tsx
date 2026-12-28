import {
  canManageOrganization,
  canManageOrganizationBilling,
  isOrganizationGroupsEnabled,
} from '@kilocode/app-shared/organizations';
import { useRouter } from 'expo-router';
import { type TFunction } from 'i18next';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { Plus, Users } from '@/components/ui/icons';

import { EmptyState, StateAction } from '@/components/empty-state';
import { DefaultModelAccessSheet } from '@/components/organization/default-model-access-sheet';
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
import {
  useOrgGroupMutations,
  useOrgGroupPolicySettings,
  useOrgGroups,
} from '@/lib/hooks/use-org-groups-queries';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  buildDefaultModelAccessSaveAction,
  type DefaultModelAccessMode,
  type DefaultModelAccessPolicy,
  defaultModelAccessSummaryText,
  resolveDefaultModelAccessPolicy,
} from '@/lib/organization/default-model-access-policy';

const GROUP_FORM_PATH = '/(app)/(tabs)/(3_profile)/organization/group-form' as const;

function defaultPolicyRowSummary(
  t: TFunction,
  {
    isPending,
    isError,
    policy,
  }: {
    isPending: boolean;
    isError: boolean;
    policy: DefaultModelAccessPolicy | undefined;
  }
): string | undefined {
  if (isPending) {
    return undefined;
  }
  if (isError) {
    return t('common.couldNotLoad');
  }
  return defaultModelAccessSummaryText(t, policy);
}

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
 * group and opens one to change it, which the server allows an owner or admin; a
 * plain member sees the groups their own policies come from, read-only. Deleting
 * lives in the group's form, so the list carries no per-row actions.
 *
 * The Defaults section mirrors the web page's default model-access policy: every
 * billing role on Enterprise sees it, and only an owner or admin can change it.
 */
export function OrganizationGroupsScreen() {
  const router = useRouter();
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const enterprise = isOrganizationGroupsEnabled(org?.plan);
  const canManage = canManageOrganization(role);
  const canManageBilling = canManageOrganizationBilling(role);
  const canViewDefaults = enterprise && canManageBilling;
  const groupsQuery = useOrgGroups(organizationId, enterprise);
  const policyQuery = useOrgGroupPolicySettings(organizationId, canViewDefaults);
  const mutations = useOrgGroupMutations(organizationId ?? '', canManageBilling);
  const [defaultsOpen, setDefaultsOpen] = useState(false);

  const openGroupForm = (groupId?: string) => {
    router.push({
      pathname: GROUP_FORM_PATH,
      params: groupId === undefined ? {} : { groupId },
    });
  };

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={t('organization.settingsOnWeb.groups')} />;
  }

  const data = groupsQuery.data;
  const managerGroups = data?.access === 'manager' ? data.groups : null;
  const memberGroups = data?.access === 'member' ? data.groups : null;
  const errorView = groupsQuery.isError ? selectOrgListErrorView(groupsQuery.error) : null;
  const defaultPolicy = resolveDefaultModelAccessPolicy(policyQuery.data?.defaultPolicies);
  const defaultSummary = defaultPolicyRowSummary(t, {
    isPending: policyQuery.isPending,
    isError: policyQuery.isError,
    policy: defaultPolicy,
  });
  // A plan gate, a failed read, or an empty list is the whole surface; a member
  // view, a list, or the loading skeleton keeps the scroller. The skeleton is
  // pending with no data, so it is excluded from the empty-list test explicitly:
  // outside the scroller it would paint without the page gutter and the list
  // would then shift when it landed. A billing role also sees the Defaults
  // section, so the scroller stays even when the groups list is empty or failed.
  const wholeSurface =
    !enterprise ||
    (!canViewDefaults &&
      (errorView !== null ||
        (!groupsQuery.isPending &&
          memberGroups === null &&
          (managerGroups === null || managerGroups.length === 0))));

  let groupsBody: ReactNode = null;
  if (groupsQuery.isPending) {
    groupsBody = <GroupsSkeleton />;
  } else if (errorView) {
    groupsBody = (
      <QueryError
        variant={errorView.variant}
        onRetry={errorView.showRetry ? () => void groupsQuery.refetch() : undefined}
        isRetrying={groupsQuery.isFetching}
      />
    );
  } else if (memberGroups !== null) {
    groupsBody = (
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
    groupsBody = (
      <EmptyState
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
    );
  } else {
    groupsBody = (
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
    );
  }

  const body: ReactNode = !enterprise ? (
    // One plan-gated presentation, shared with Kilo Pass and AI Guardrails: a
    // title, what the screen would show, and no action the app cannot take.
    <EmptyState
      icon={Users}
      title={t('organizationModelAccess.enterpriseOnlyTitle')}
      description={t('organization.groups.enterpriseOnly')}
    />
  ) : (
    <>
      {canViewDefaults ? (
        <Section label={t('organization.groups.defaults.section')}>
          <RowGroup>
            <OrgRecordRow
              title={t('organization.groups.defaults.rowLabel')}
              meta={defaultSummary}
              accessibilityLabel={t('organization.groups.defaults.rowLabel')}
              onPress={() => {
                setDefaultsOpen(true);
              }}
            />
          </RowGroup>
        </Section>
      ) : null}
      {groupsBody}
    </>
  );

  const saveDefaultPolicy = (mode: DefaultModelAccessMode) => {
    const action = buildDefaultModelAccessSaveAction(mode, defaultPolicy);
    const onSuccess = () => {
      setDefaultsOpen(false);
    };
    if (action.kind === 'remove') {
      mutations.removeDefaultPolicy.mutate({ policyType: action.policyType }, { onSuccess });
      return;
    }
    mutations.setDefaultPolicy.mutate({ policy: action.policy }, { onSuccess });
  };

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
      {canViewDefaults ? (
        <DefaultModelAccessSheet
          visible={defaultsOpen}
          onClose={() => {
            setDefaultsOpen(false);
          }}
          policy={defaultPolicy}
          isPending={policyQuery.isPending}
          isError={policyQuery.isError}
          error={policyQuery.error}
          isFetching={policyQuery.isFetching}
          canEdit={canManage}
          saving={mutations.setDefaultPolicy.isPending || mutations.removeDefaultPolicy.isPending}
          onRetry={() => {
            void policyQuery.refetch();
          }}
          onSave={saveDefaultPolicy}
        />
      ) : null}
    </View>
  );
}
