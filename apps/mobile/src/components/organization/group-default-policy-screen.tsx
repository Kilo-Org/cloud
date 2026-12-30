import {
  canManageOrganization,
  canManageOrganizationBilling,
  isOrganizationGroupsEnabled,
} from '@kilocode/app-shared/organizations';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { GroupModelAccessEditorView } from '@/components/organization/group-model-access-editor';
import {
  findModelAccessPolicy,
  groupModelAccessDraft,
  groupModelPolicyChange,
  type ModelAccessCatalog,
  type OrgGroupModelAccessPolicy,
} from '@/components/organization/group-model-access-model';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { selectOrgListErrorView } from '@/components/organization/org-list-error-view';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { Lock } from '@/components/ui/icons';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { ScreenFooter } from '@/components/ui/screen-footer';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  useOrgGroupMutations,
  useOrgGroupPolicyEditorData,
  useOrgGroupPolicySettings,
} from '@/lib/hooks/use-org-groups-queries';
import { isMoneyRole, useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const TITLE_KEY = 'organization.groups.defaultModelAccess';

type GroupModelAccessDraft = ReturnType<typeof groupModelAccessDraft>;

type GroupDefaultPolicyViewProps =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{
      kind: 'error';
      error: unknown;
      isRetrying: boolean;
      onRetry?: () => void;
    }>
  | Readonly<{
      kind: 'ready';
      savedPolicy: OrgGroupModelAccessPolicy | undefined;
      draft: GroupModelAccessDraft;
      onDraftChange: (draft: GroupModelAccessDraft) => void;
      canEdit: boolean;
      catalog: ModelAccessCatalog | undefined;
      catalogIsPending: boolean;
      catalogIsError: boolean;
      catalogError: unknown;
      catalogIsRetrying: boolean;
      onRetryCatalog: () => void;
      saving: boolean;
      onSave: () => void;
      footerClearance?: 'safe-area' | 'tab-bar';
    }>;

/**
 * The default group model-access policy body, presentational so the design-gate
 * fixture can render its loading, failure, read-only and editable states.
 */
export function GroupDefaultPolicyView(props: GroupDefaultPolicyViewProps) {
  const { t } = useTranslation();

  if (props.kind === 'loading') {
    return (
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-3">
          <Skeleton className="h-4 w-3/4 rounded bg-muted-soft" />
          <Skeleton className="h-14 w-full rounded-lg bg-muted-soft" />
          <Skeleton className="h-14 w-full rounded-lg bg-muted-soft" />
          <View className="gap-0">
            <RowSkeleton subtitle />
            <RowSkeleton subtitle />
            <RowSkeleton subtitle />
          </View>
        </View>
      </TabScreenScrollView>
    );
  }

  if (props.kind === 'error') {
    const errorView = selectOrgListErrorView(props.error);
    return (
      <QueryError
        variant={errorView.variant}
        title={t('organizationModelAccess.loadError')}
        onRetry={props.onRetry}
        isRetrying={props.isRetrying}
      />
    );
  }

  const dirty = groupModelPolicyChange(props.savedPolicy, props.draft) !== undefined;
  return (
    <View className="flex-1">
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-3">
          <Text
            variant="muted"
            accessibilityHint={t('organization.groups.modelAccessDescriptionDefault')}
          >
            {t('organization.groups.defaultModelAccessDescription')}
          </Text>
          {props.canEdit ? null : (
            <Text variant="caption">{t('organizationModelAccess.readOnly')}</Text>
          )}
          {props.savedPolicy === undefined && props.draft.mode === 'default' ? (
            <Text variant="caption">{t('organization.groups.defaultModelAccessEmpty')}</Text>
          ) : null}
          <GroupModelAccessEditorView
            target="default"
            draft={props.draft}
            onChangeDraft={props.onDraftChange}
            disabled={!props.canEdit || props.saving}
            showDescription={false}
            catalog={props.catalog}
            isPending={props.catalogIsPending}
            isError={props.catalogIsError}
            error={props.catalogError}
            isRetrying={props.catalogIsRetrying}
            onRetry={props.onRetryCatalog}
          />
        </View>
      </TabScreenScrollView>
      {props.canEdit ? (
        <ScreenFooter clearance={props.footerClearance ?? 'tab-bar'}>
          <Button loading={props.saving} disabled={!dirty || props.saving} onPress={props.onSave}>
            <Text>{t('common.save')}</Text>
          </Button>
        </ScreenFooter>
      ) : null}
    </View>
  );
}

type GroupDefaultPolicyEditorBodyProps = Readonly<{
  organizationId: string;
  canEdit: boolean;
  canManageBilling: boolean;
  savedPolicy: OrgGroupModelAccessPolicy | undefined;
  catalog: ModelAccessCatalog | undefined;
  catalogIsPending: boolean;
  catalogIsError: boolean;
  catalogError: unknown;
  catalogIsRetrying: boolean;
  onRetryCatalog: () => void;
}>;

function GroupDefaultPolicyEditorBody({
  organizationId,
  canEdit,
  canManageBilling,
  savedPolicy,
  catalog,
  catalogIsPending,
  catalogIsError,
  catalogError,
  catalogIsRetrying,
  onRetryCatalog,
}: GroupDefaultPolicyEditorBodyProps) {
  const [draft, setDraft] = useState(() => groupModelAccessDraft(savedPolicy));
  const mutations = useOrgGroupMutations(organizationId, canManageBilling);
  const change = groupModelPolicyChange(savedPolicy, draft);
  const saving = mutations.setDefaultPolicy.isPending || mutations.removeDefaultPolicy.isPending;
  const onSave = () => {
    if (!canEdit || change === undefined) {
      return;
    }
    if (change === null) {
      mutations.removeDefaultPolicy.mutate(
        { policyType: 'model_access' },
        {
          onSuccess: () => {
            setDraft(groupModelAccessDraft(undefined));
          },
        }
      );
      return;
    }
    mutations.setDefaultPolicy.mutate(
      { policy: change },
      {
        onSuccess: () => {
          setDraft(groupModelAccessDraft(change));
        },
      }
    );
  };
  return (
    <GroupDefaultPolicyView
      kind="ready"
      savedPolicy={savedPolicy}
      draft={draft}
      onDraftChange={setDraft}
      canEdit={canEdit}
      catalog={catalog}
      catalogIsPending={catalogIsPending}
      catalogIsError={catalogIsError}
      catalogError={catalogError}
      catalogIsRetrying={catalogIsRetrying}
      onRetryCatalog={onRetryCatalog}
      saving={saving}
      onSave={onSave}
    />
  );
}

/**
 * The organization's default group model-access policy. Owners, admins and
 * billing managers may view it on Enterprise; only owners and admins may change
 * it. Billing managers read the same policy without a save action.
 */
export function GroupDefaultPolicyScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const enterprise = isOrganizationGroupsEnabled(org?.plan);
  const canViewSettings = canManageOrganizationBilling(role);
  const canEdit = canManageOrganization(role);
  const settingsQuery = useOrgGroupPolicySettings(organizationId, enterprise && canViewSettings);
  const catalogQuery = useOrgGroupPolicyEditorData(organizationId, enterprise && canViewSettings);

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={t(TITLE_KEY)} />;
  }

  if (!enterprise) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t(TITLE_KEY)} />
        <EmptyState
          icon={Lock}
          title={t('organizationModelAccess.enterpriseOnlyTitle')}
          description={t('organization.groups.enterpriseOnly')}
        />
      </View>
    );
  }

  if (!canViewSettings) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t(TITLE_KEY)} />
        <PermissionDenied
          description={t('organization.groups.defaultModelAccessPermission')}
          showBack={false}
        />
      </View>
    );
  }

  let body: ReactNode = null;
  if (settingsQuery.data == null) {
    body = settingsQuery.isError ? (
      <GroupDefaultPolicyView
        kind="error"
        error={settingsQuery.error}
        isRetrying={settingsQuery.isFetching}
        onRetry={
          selectOrgListErrorView(settingsQuery.error).showRetry
            ? () => void settingsQuery.refetch()
            : undefined
        }
      />
    ) : (
      <GroupDefaultPolicyView kind="loading" />
    );
  } else {
    body = (
      <GroupDefaultPolicyEditorBody
        key={organizationId}
        organizationId={organizationId}
        canEdit={canEdit}
        canManageBilling={isMoneyRole(role)}
        savedPolicy={findModelAccessPolicy(settingsQuery.data.defaultPolicies)}
        catalog={catalogQuery.data?.catalog}
        catalogIsPending={catalogQuery.isPending}
        catalogIsError={catalogQuery.isError}
        catalogError={catalogQuery.error}
        catalogIsRetrying={catalogQuery.isFetching}
        onRetryCatalog={() => void catalogQuery.refetch()}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t(TITLE_KEY)} />
      {body}
    </View>
  );
}
