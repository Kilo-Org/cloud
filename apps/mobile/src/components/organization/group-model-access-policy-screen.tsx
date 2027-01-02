/* eslint-disable max-lines -- one policy editor shared by the live screen and the development fixture: mode, lists, read-only state, save status, and the data guards share one component. */
import {
  canManageOrganization,
  canManageOrganizationBilling,
  isOrganizationGroupsEnabled,
} from '@kilocode/app-shared/organizations';
import { type Href } from 'expo-router';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, useWindowDimensions, View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { ModelAllowList, ProviderAllowList } from '@/components/organization/model-access-lists';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { selectOrgListErrorView } from '@/components/organization/org-list-error-view';
import { useMetadataLeaveGuard } from '@/components/profiles/use-metadata-leave-guard';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Lock, SlidersHorizontal } from '@/components/ui/icons';
import { ScreenFooter } from '@/components/ui/screen-footer';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  useOrgGroup,
  useOrgGroupPolicyEditorData,
  useOrgGroupPolicyMutations,
  useOrgGroupPolicySettings,
} from '@/lib/hooks/use-org-groups-queries';
import { isMoneyRole, useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  applyPolicyListDraft,
  changePolicyMode,
  type GroupModelAccessPolicyDraft,
  type GroupModelAccessPolicyMode,
  isPolicyCatalogEmpty,
  isVirtualProviderAlone,
  type ModelAccessPolicy,
  type PolicyCatalog,
  policyCatalogRows,
  policyDraftFromPolicy,
  policyDraftKey,
  policyDraftsEqual,
  policyFromDraft,
  rebasePolicyDraft,
  unlistedPolicyCounts,
} from '@/lib/organization/group-model-access-policy';
import { type SettingsSaveFailure, settingsSaveStatus } from '@/lib/organization/settings-save';
import { useSideInsetMarginStyle, useSideInsetStyle } from '@/lib/screen-insets';
import { knownServerErrorMessage } from '@/lib/server-error-copy';

const GROUPS_LIST_PATH = '/(app)/(tabs)/(3_profile)/organization/groups' as const;

type PolicyTarget = 'group' | 'default';

type PolicyTab = 'models' | 'providers';

type EditorProps = Readonly<{
  title: string;
  subtitle?: string;
  backFallback?: Href;
  target: PolicyTarget;
  savedPolicy: ModelAccessPolicy | undefined;
  catalog: PolicyCatalog;
  canEdit: boolean;
  canManageBilling?: boolean;
  onSave: (draft: GroupModelAccessPolicyDraft) => Promise<void>;
  onRetryCatalog?: () => void;
  catalogIsFetching?: boolean;
  footerClearance?: 'safe-area' | 'tab-bar';
}>;

/** The loading shape the screen reserves while its policy and catalog reads land. */
export function GroupModelAccessPolicySkeleton() {
  return (
    <View className="gap-3 px-4 pt-3">
      <Skeleton className="h-14 rounded-lg" />
      <Skeleton className="h-10 rounded-lg" />
      <Skeleton className="h-16 rounded-lg" />
      <Skeleton className="h-16 rounded-lg" />
    </View>
  );
}

/**
 * The policy editor: mode selection, the selected Models and Providers lists,
 * the read-only billing-manager presentation, and the Save action.
 */
export function GroupModelAccessPolicyEditor({
  title,
  subtitle,
  backFallback,
  target,
  savedPolicy,
  catalog,
  canEdit,
  canManageBilling = false,
  onSave,
  onRetryCatalog,
  catalogIsFetching = false,
  footerClearance = 'tab-bar',
}: EditorProps) {
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const { height: windowHeight } = useWindowDimensions();
  const compactEmpty = windowHeight < 700;
  const initialSavedDraft = useMemo(() => policyDraftFromPolicy(savedPolicy), [savedPolicy]);
  const savedKey = policyDraftKey(initialSavedDraft);
  const [editor, setEditor] = useState(() => ({
    syncedKey: savedKey,
    baseline: initialSavedDraft,
    draft: initialSavedDraft,
    lastSelected: initialSavedDraft.mode === 'selected' ? initialSavedDraft : undefined,
  }));
  const { baseline, draft } = editor;
  const [tab, setTab] = useState<PolicyTab>('models');
  if (savedKey !== editor.syncedKey) {
    setEditor(previous => {
      const nextDraft = rebasePolicyDraft(previous.baseline, previous.draft, initialSavedDraft);
      return {
        syncedKey: savedKey,
        baseline: initialSavedDraft,
        draft: nextDraft,
        lastSelected:
          nextDraft.mode === 'selected'
            ? nextDraft
            : (previous.lastSelected ??
              (initialSavedDraft.mode === 'selected' ? initialSavedDraft : undefined)),
      };
    });
  }
  const { feedback, begin, clearWhere } = useSurfaceFeedback<SettingsSaveFailure>();
  const saving = feedback.status === 'pending';
  const dirty = !policyDraftsEqual(draft, baseline);
  const guard = useMetadataLeaveGuard({
    enabled: canEdit,
    isDirty: () => dirty,
    saving,
  });
  const rows = useMemo(
    () => policyCatalogRows(catalog, draft.mode === 'selected' ? draft : undefined),
    [catalog, draft]
  );
  const emptyCatalog = isPolicyCatalogEmpty(catalog);
  const unlisted = unlistedPolicyCounts(catalog, draft);
  const listDraft = useMemo(
    () => ({
      modelAllowList: draft.mode === 'selected' ? draft.modelAllowList : [],
      providerAllowList: draft.mode === 'selected' ? draft.providerAllowList : [],
    }),
    [draft]
  );

  const updateDraft = (next: GroupModelAccessPolicyDraft) => {
    if (!canEdit || saving) {
      return;
    }
    clearWhere(() => true);
    setEditor(previous => ({
      ...previous,
      draft: next,
      lastSelected: next.mode === 'selected' ? next : previous.lastSelected,
    }));
  };

  const onModeChange = (mode: GroupModelAccessPolicyMode) => {
    updateDraft(changePolicyMode(draft, mode, editor.lastSelected ?? baseline));
  };

  const onListChange = (next: {
    modelAllowList: readonly string[];
    providerAllowList: readonly string[];
  }) => {
    updateDraft(applyPolicyListDraft(draft, next));
  };

  const save = async () => {
    if (!canEdit || !dirty || saving) {
      return;
    }
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    try {
      await onSave(draft);
      if (!attempt.owns()) {
        return;
      }
      // The mutation's refetch is already in flight. Keep the baseline at the
      // draft we just saved without marking the stale prop key as seen, so the
      // refetch settles through the rebase path and preserves any edit the
      // person started while it was landing.
      setEditor(previous => ({
        ...previous,
        baseline: draft,
        draft,
      }));
      attempt.succeed();
    } catch (error) {
      attempt.fail({
        kind: 'save-failed',
        message:
          knownServerErrorMessage(error, canManageBilling, 'absent') ??
          t('organizationGuardrails.statusFailed'),
      });
    }
  };

  const statusMessage = settingsSaveStatus({
    t,
    feedback,
    draftIsDirty: dirty,
    blockingIssue: null,
  });

  const modeOptions: readonly {
    value: GroupModelAccessPolicyMode;
    label: string;
    accessibilityLabel: string;
    accessibilityHint?: string;
  }[] = [
    {
      value: 'default',
      label: t('agentChat.newSession.branchDefault'),
      accessibilityLabel: t('organizationModelAccess.policy.modeDefault'),
      accessibilityHint: t('organizationModelAccess.policy.modeDefaultSpoken'),
    },
    {
      value: 'all',
      label: t('organizationModelAccess.policy.modeAll'),
      accessibilityLabel: t('organizationModelAccess.policy.modeAllSpoken'),
    },
    {
      value: 'none',
      label: t('organizationModelAccess.policy.modeNone'),
      accessibilityLabel: t(
        target === 'group'
          ? 'organizationModelAccess.policy.modeGroupNoneSpoken'
          : 'organizationModelAccess.policy.modeDefaultNoneSpoken'
      ),
    },
    {
      value: 'selected',
      label: t('organizationModelAccess.policy.modeSelected'),
      accessibilityLabel: t('organizationModelAccess.policy.modeSelectedSpoken'),
    },
  ];

  const modeControl = (
    <SegmentedControl
      options={modeOptions}
      value={draft.mode}
      onChange={onModeChange}
      disabled={!canEdit || saving}
      accessibilityLabel={t('organizationModelAccess.policy.modeAccessibilityLabel')}
    />
  );

  const description = t(
    target === 'group'
      ? 'organizationModelAccess.policy.descriptionGroup'
      : 'organizationModelAccess.policy.descriptionDefault'
  );

  const header = <ScreenHeader title={title} subtitle={subtitle} backFallback={backFallback} />;

  const selectedMode = draft.mode === 'selected';
  const selectedEmpty =
    selectedMode && emptyCatalog && unlisted.models === 0 && unlisted.providers === 0;

  const body =
    selectedMode && !selectedEmpty ? (
      <View className="flex-1">
        <View style={sideInsetStyle}>
          <View className="gap-2 px-4 pt-3">
            {modeControl}
            {canEdit ? null : (
              <Text variant="caption">{t('organizationModelAccess.policy.readOnly')}</Text>
            )}
            <SegmentedControl
              options={[
                {
                  value: 'models' as const,
                  label: t('organizationModelAccess.tabModels'),
                },
                {
                  value: 'providers' as const,
                  label: t('organizationModelAccess.tabProviders'),
                },
              ]}
              value={tab}
              onChange={nextTab => {
                if (!saving) {
                  setTab(nextTab);
                }
              }}
              disabled={saving}
              accessibilityLabel={t('organizationModelAccess.policy.listsAccessibilityLabel')}
              semantics="tabs"
            />
            {unlisted.models > 0 || unlisted.providers > 0 ? (
              <Text variant="caption">{t('organizationModelAccess.policy.unlistedNote')}</Text>
            ) : null}
            {tab === 'providers' && isVirtualProviderAlone(draft) ? (
              <View className="rounded-xl border border-warn-tile-border bg-warn-tile-bg px-3 py-2">
                <Text className="text-foreground">
                  {t('organizationModelAccess.policy.virtualProviderWarning')}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
        <View className="flex-1">
          {tab === 'models' ? (
            <ModelAllowList
              models={rows.models}
              draft={listDraft}
              onChange={onListChange}
              disabled={!canEdit || saving}
              showDescription={false}
              reserveBottomBand={false}
            />
          ) : (
            <ProviderAllowList
              providers={rows.providers}
              names={rows.providerNames}
              draft={listDraft}
              onChange={onListChange}
              disabled={!canEdit || saving}
              showDescription={false}
              reserveBottomBand={false}
            />
          )}
        </View>
      </View>
    ) : (
      <ScrollView
        className="flex-1"
        style={sideInsetMarginStyle}
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {modeControl}
        {canEdit ? null : (
          <Text variant="caption">{t('organizationModelAccess.policy.readOnly')}</Text>
        )}
        <Text variant="muted">{description}</Text>
        {selectedEmpty ? (
          <EmptyState
            icon={SlidersHorizontal}
            title={t('organizationModelAccess.policy.emptyTitle')}
            description={t('organizationModelAccess.policy.emptyDescription')}
            placement="top"
            inset="none"
            compact={compactEmpty}
          />
        ) : null}
        {selectedEmpty && onRetryCatalog !== undefined ? (
          <Button variant="outline" loading={catalogIsFetching} onPress={onRetryCatalog}>
            <Text>{t('common.retry')}</Text>
          </Button>
        ) : null}
      </ScrollView>
    );

  return (
    <View className="flex-1 bg-background">
      {header}
      {body}
      {canEdit ? (
        <ScreenFooter clearance={footerClearance}>
          <View className="flex-row items-center gap-2">
            <View className="min-h-5 flex-1 justify-center">
              <AccessibleStatus
                message={statusMessage}
                tone={feedback.status === 'failed' ? 'error' : 'status'}
                className="text-sm"
              />
            </View>
            <Button loading={saving} disabled={!dirty || saving} onPress={() => void save()}>
              <Text>{t('common.save')}</Text>
            </Button>
          </View>
        </ScreenFooter>
      ) : null}
      {guard.dialog}
    </View>
  );
}

/**
 * One organization group's model-access policy, or the organization's default
 * model-access policy when `groupId` is null.
 */
export function GroupModelAccessPolicyScreen({ groupId }: Readonly<{ groupId: string | null }>) {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const target: PolicyTarget = groupId === null ? 'default' : 'group';
  const enterprise = isOrganizationGroupsEnabled(org?.plan);
  const canManage = canManageOrganization(role);
  const canRead = canManage || canManageOrganizationBilling(role);
  const ready = !isResolving && organizationId != null && org != null && enterprise && canRead;

  const groupQuery = useOrgGroup(organizationId, groupId, ready && target === 'group');
  const settingsQuery = useOrgGroupPolicySettings(organizationId, ready && target === 'default');
  const editorQuery = useOrgGroupPolicyEditorData(organizationId, ready);
  const mutations = useOrgGroupPolicyMutations(organizationId ?? '', isMoneyRole(role));

  const title = t('organizationModelAccess.policy.title');

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={title} backFallback={GROUPS_LIST_PATH as Href} />;
  }

  if (!enterprise) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={GROUPS_LIST_PATH as Href} />
        <EmptyState
          icon={Lock}
          title={t('organizationModelAccess.enterpriseOnlyTitle')}
          description={t('organization.groups.enterpriseOnly')}
        />
      </View>
    );
  }

  if (!canRead) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={GROUPS_LIST_PATH as Href} />
        <PermissionDenied
          description={t('organizationModelAccess.policy.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  const primaryQuery = target === 'group' ? groupQuery : settingsQuery;
  const primaryErrorView = primaryQuery.isError ? selectOrgListErrorView(primaryQuery.error) : null;
  const editorErrorView = editorQuery.isError ? selectOrgListErrorView(editorQuery.error) : null;
  // A background refetch can fail while the cached policy or catalog still
  // answers. Only a missing payload or a terminal failure replaces the editor;
  // a retryable background failure leaves the cached draft on screen.
  const blockingError = (view: typeof primaryErrorView, hasData: boolean) =>
    view !== null && (!hasData || !view.showRetry) ? view : null;
  const errorView =
    blockingError(primaryErrorView, primaryQuery.data != null) ??
    blockingError(editorErrorView, editorQuery.data != null);

  if (errorView !== null) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={GROUPS_LIST_PATH as Href} />
        <QueryError
          variant={errorView.variant}
          title={
            errorView.variant === 'not-found' && target === 'group'
              ? undefined
              : t('organizationModelAccess.loadError')
          }
          message={
            errorView.variant === 'not-found' && target === 'group'
              ? t('organization.groups.notFound')
              : undefined
          }
          onRetry={
            errorView.showRetry
              ? () => {
                  void primaryQuery.refetch();
                  void editorQuery.refetch();
                }
              : undefined
          }
          isRetrying={primaryQuery.isFetching || editorQuery.isFetching}
        />
      </View>
    );
  }

  if (primaryQuery.isPending || editorQuery.isPending) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={GROUPS_LIST_PATH as Href} />
        <GroupModelAccessPolicySkeleton />
      </View>
    );
  }

  const savedPolicy =
    target === 'group'
      ? groupQuery.data?.group.policies[0]
      : settingsQuery.data?.defaultPolicies[0];
  const catalog: PolicyCatalog = editorQuery.data?.catalog ?? { providers: [] };

  const savePolicy = async (draft: GroupModelAccessPolicyDraft) => {
    if (!canManage) {
      return;
    }
    const policy = policyFromDraft(draft);
    if (target === 'group') {
      if (groupId === null) {
        return;
      }
      if (policy === null) {
        await mutations.removePolicy.mutateAsync({ groupId });
        return;
      }
      await mutations.setPolicy.mutateAsync({ groupId, policy });
      return;
    }
    if (policy === null) {
      await mutations.removeDefaultPolicy.mutateAsync();
      return;
    }
    await mutations.setDefaultPolicy.mutateAsync({ policy });
  };

  return (
    <GroupModelAccessPolicyEditor
      key={`${target}:${groupId ?? 'default'}`}
      title={title}
      subtitle={
        target === 'group'
          ? groupQuery.data?.group.name
          : t('organizationModelAccess.policy.subtitleDefault')
      }
      backFallback={GROUPS_LIST_PATH as Href}
      target={target}
      savedPolicy={savedPolicy}
      catalog={catalog}
      canEdit={canManage}
      canManageBilling={isMoneyRole(role)}
      onSave={savePolicy}
      onRetryCatalog={() => void editorQuery.refetch()}
      catalogIsFetching={editorQuery.isFetching}
    />
  );
}
