/* eslint-disable max-lines -- one form owns the draft, both list policies and the leave guard; the Providers tab's display names add a prop to that whole, and splitting it would duplicate the shared state. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { AutoRoutingHandoffSection } from '@/components/organization/auto-routing-handoff-section';
import { ModelAllowList, ProviderAllowList } from '@/components/organization/model-access-lists';
import { ModelDetailsSheet } from '@/components/organization/model-details-sheet';
import { GatewaySettingsSection } from '@/components/organization/providers-gateways-section';
import { useMetadataLeaveGuard } from '@/components/profiles/use-metadata-leave-guard';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Text } from '@/components/ui/text';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import {
  type OrgGatewaySettings,
  useSaveOrgModelAccess,
} from '@/lib/hooks/use-org-settings-queries';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useSideInsetStyle } from '@/lib/screen-insets';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import {
  type AvailableModel,
  type CatalogModel,
  draftsEqual,
  hasCatalogProviders,
  initialDraft,
  type ModelAccessDraft,
  modelAccessSave,
  type ModelRow,
  modelRows,
  prepareUsableModels,
  providerRows,
  toggleModel,
  toggleProvider,
} from '@/lib/organization/model-access';
import { type ModelsByProviderResult } from '@/lib/organization/model-details';
import { type SettingsSaveFailure, settingsSaveStatus } from '@/lib/organization/settings-save';
import {
  formEdits,
  type FormState,
  isModelAccessFormDraft,
  type ModelAccessEdits,
  providerDataNotice,
  rebaseForm,
} from '@/lib/organization/model-access-form-state';
import { orgModelAccessFormDraftKey } from '@/lib/persist/drafts';
import { useFormDraft } from '@/lib/persist/use-form-draft';

type Tab = 'models' | 'providers' | 'gateways' | 'auto-routing';

/** The reason a save is refused, by the refusal `modelAccessSave` returned. */
const BLOCKING_ISSUE_KEYS = {
  'provider-catalog-unavailable': 'organizationModelAccess.providersNeedCatalog',
  'empty-provider-list': 'organizationModelAccess.emptyProviderList',
  'empty-model-list': 'organizationModelAccess.emptyModelList',
} as const;

const noopProviderDetailsRetry = () => undefined;

/**
 * The two lists the organization's routing policy is: which providers may
 * serve it, and which models it enables. Both save together, because the server
 * stores them as one policy.
 *
 * Back asks Keep editing / Discard while the draft holds unsaved edits.
 */
export function ModelAccessForm({
  organizationId,
  canEdit,
  canManageBilling = false,
  models,
  catalog,
  catalogIsPending,
  catalogUnavailable,
  catalogIsFetching,
  onRetryCatalog,
  providerAllowList,
  modelAllowList,
  modelDenyList,
  disableNewModels,
  providerNames,
  gateway,
  gatewayIsError,
  gatewayIsFetching,
  onRetryGateway,
  providerDetails,
  providerDetailsIsPending = false,
  providerDetailsIsError = false,
  providerDetailsIsFetching = false,
  onRetryProviderDetails = noopProviderDetailsRetry,
}: Readonly<{
  organizationId: string;
  canEdit: boolean;
  /** Whether the reader may change the plan; it picks the refusal's sentence. */
  canManageBilling?: boolean;
  models: readonly AvailableModel[];
  /** The gateway's whole catalog; empty while it is pending or unavailable. */
  catalog: readonly CatalogModel[];
  /**
   * The catalog query has not settled yet, so an empty catalog is a pending
   * load rather than missing provider data.
   */
  catalogIsPending: boolean;
  /**
   * The catalog's own query failed, so the form shows the saved lists and the
   * organization's models and offers a retry instead of a full-screen error.
   */
  catalogUnavailable: boolean;
  catalogIsFetching: boolean;
  onRetryCatalog: () => void;
  providerAllowList: readonly string[] | undefined;
  modelAllowList?: readonly string[];
  modelDenyList: readonly string[] | undefined;
  disableNewModels?: boolean;
  providerNames: Readonly<Record<string, string>>;
  gateway: OrgGatewaySettings | undefined;
  gatewayIsError: boolean;
  gatewayIsFetching: boolean;
  onRetryGateway: () => void;
  providerDetails?: ModelsByProviderResult;
  providerDetailsIsPending?: boolean;
  providerDetailsIsError?: boolean;
  providerDetailsIsFetching?: boolean;
  onRetryProviderDetails?: () => void;
}>) {
  const { t } = useTranslation();
  // The lists take the tab-screen frame, which also carries the window side
  // insets; the header above them takes the same ones so the controls and the
  // rows stay in one column on a landscape display cutout.
  const sideInsetStyle = useSideInsetStyle();
  // The screen resolves the reader's role once and hands it down: this form
  // renders no billing step beside the failure line, so a money role reads the
  // sentence that names the destination instead of one that claims an owner
  // must act.
  const save = useSaveOrgModelAccess(organizationId, canManageBilling);
  const { feedback, begin, clearWhere } = useSurfaceFeedback<SettingsSaveFailure>();
  const [tab, setTab] = useState<Tab>('models');
  const [detailsModel, setDetailsModel] = useState<ModelRow | null>(null);
  // A provider saved in the allow list but no longer served by any catalog model
  // still gates routing, so the list keeps it instead of hiding a value the
  // admin can then never remove. The rows themselves come from the whole
  // gateway catalog, because the organization's own model list omits every model
  // of a provider it may not use: a provider turned off would otherwise lose its
  // row and could never be turned back on.
  const source = useMemo(() => {
    const providers = providerRows({
      catalog,
      available: models,
      savedAllowList: providerAllowList,
    });
    const settings = {
      provider_allow_list: providerAllowList,
      model_allow_list: modelAllowList,
      model_deny_list: modelDenyList,
      disable_new_models: disableNewModels,
    };
    const rows = modelRows({
      catalog,
      available: models,
      configuredIds: modelAllowList ?? modelDenyList ?? [],
    });
    const modelIds = rows.filter(row => !row.exempt).map(row => row.id);
    const exemptModelIds = new Set(rows.filter(row => row.exempt).map(row => row.id));
    const serverDraft = initialDraft(settings, providers, modelIds);
    const allModels = [...catalog, ...models];
    // Normalize the catalog once per catalog/settings change, so every form
    // render reuses the policy check work instead of rescanning it.
    const preparedModels = prepareUsableModels(allModels, exemptModelIds);
    // A partial catalog can hide an edited id. Its classification can change
    // even when all visible switches stay the same.
    const syncedKey = JSON.stringify([
      serverDraft,
      modelAllowList === undefined,
      modelDenyList ?? [],
      disableNewModels ?? false,
    ]);
    return {
      syncedKey,
      settings,
      providers,
      modelIds,
      exemptModelIds,
      serverDraft,
      rows,
      allModels,
      preparedModels,
    };
  }, [catalog, models, providerAllowList, modelAllowList, modelDenyList, disableNewModels]);
  const {
    syncedKey: serverKey,
    providers,
    modelIds,
    exemptModelIds,
    serverDraft,
    rows,
    allModels,
    preparedModels,
  } = source;
  // Rows come from the catalog plus the saved list: an empty set is missing data.
  const providersEmpty = providers.length === 0;
  // The rows stand for the whole provider universe only when the catalog names a
  // provider itself: a saved slug holds one row, not the ones a policy filter
  // dropped. So the draft's provider list stays provisional and rebases on
  // arrival, and no save writes the rows as the organization's whole list.
  const catalogProvidersEmpty = useMemo(() => !hasCatalogProviders(catalog), [catalog]);
  const providerRowsIncomplete = catalogIsPending || catalogUnavailable || catalogProvidersEmpty;
  const [form, setForm] = useState<FormState>(() => ({
    syncedKey: serverKey,
    baseline: serverDraft,
    draft: serverDraft,
  }));
  if (serverKey !== form.syncedKey) {
    setForm(rebaseForm(source, formEdits(form)));
  }
  // A role that fails the manage check mid-session — a refetch delivering a
  // demotion — turns the screen read-only without remounting it, and the screen
  // must then present the organization's saved policy alone. So the displayed
  // draft is the saved one for that viewer while `form.draft` keeps the person's
  // edits untouched: Save is disabled and `onSave` refuses, the draft is clean
  // so Cancel is disabled and no viewer press can clear the account's stored
  // copy, and a role that comes back within the same mount shows the edits again
  // instead of discarding them.
  const { baseline } = form;
  const draft = canEdit ? form.draft : baseline;
  const enabledProviderSlugs = useMemo(
    () => new Set(draft.providerAllowList),
    [draft.providerAllowList]
  );

  // The lists also live in the account-scoped encrypted store: a device language
  // change that flips the text direction reloads the bundle, which kills this
  // tree without running its cleanup, and the toggles would come back as the
  // server's. The form has the saved lists to show, so it renders from them at
  // once and applies a restored draft once, only while the person has moved
  // nothing.
  const { userId, isLoading: isIdentityLoading } = useCurrentUserId();
  const formDraft = useFormDraft<ModelAccessEdits>({
    userId,
    isIdentityLoading,
    entityKey: orgModelAccessFormDraftKey(organizationId),
    validate: isModelAccessFormDraft,
  });
  // An edit or a tab change owns the form: a stored draft that lands later never
  // replaces what the person already moved, and a restore runs once per mount.
  const touchedRef = useRef(false);
  const restoredRef = useRef(false);
  const restoredValue = formDraft.kind === 'ready' ? formDraft.value : null;
  // A viewer who may not manage the organization never adopts a stored draft.
  // The displayed list is already the saved baseline for that viewer, and this
  // gate keeps `form.draft` clean too, so a role that returns within the same
  // mount shows the person's own edits rather than a stored draft written under
  // a viewer. The stored value stays where it is instead of being cleared: it is
  // the account's own unfinished work from a session that held the role, a
  // person may hold it again, and the durable draft exists to survive exactly
  // that reload. Nothing is lost for the viewer, who reads the saved policy, and
  // the next editor mount restores the draft as before.
  useEffect(() => {
    if (!canEdit || restoredValue === null || touchedRef.current || restoredRef.current) {
      return;
    }
    restoredRef.current = true;
    setForm(rebaseForm(source, restoredValue));
  }, [canEdit, restoredValue, source]);

  const dirty = !draftsEqual(draft, baseline);
  const saving = feedback.status === 'pending';
  // Back — the header arrow, Android Back and the back gesture — must not drop
  // the draft silently, so it asks Keep editing / Discard, the way the
  // guardrails, mode and group forms do. The dirty flag is a derivation of this
  // form's own state, including a rebase onto a new policy or catalog during
  // render, so the guard recomputes it on every render instead of taking it from
  // a change event. A save in flight owns the route: the guard drops the removal
  // rather than offering a Discard for a request that still lands.
  const guard = useMetadataLeaveGuard({
    // The controls are disabled for a viewer who may not manage the
    // organization, so the route never holds a draft of that viewer's making.
    enabled: canEdit,
    isDirty: () => dirty,
    saving,
    // A confirmed Discard is the person dropping the edits on purpose, so the
    // stored draft goes with them; Cancel drops it the same way. Without this
    // the next mount would restore exactly what they threw away.
    onDiscard: formDraft.clear,
  });
  const savePayload = useMemo(
    () =>
      modelAccessSave({
        savedAllowList: providerAllowList,
        baseline,
        draft,
        // A provider list the rows cannot stand for is not a policy of no providers.
        providerCatalogLoaded: !providerRowsIncomplete,
        models: allModels,
        exemptModelIds,
        preparedModels,
      }),
    [
      providerAllowList,
      baseline,
      draft,
      providerRowsIncomplete,
      allModels,
      exemptModelIds,
      preparedModels,
    ]
  );
  const blockingIssue =
    savePayload.kind === 'ready' ? null : t(BLOCKING_ISSUE_KEYS[savePayload.kind]);
  // A viewer who may not manage the organization cannot write, so Save is
  // disabled for the same reason the two lists are; the rest of the reading —
  // a clean draft, a save in flight, a refused payload — holds either way.
  const cannotSave = !canEdit || !dirty || saving || savePayload.kind !== 'ready';
  // A failed catalog query holds no cached data, so TanStack Query flips it back
  // to pending while its retry runs. Remember the failure for this mount so the
  // notice and its loading Retry stay visible across that wait, while a first
  // load remains notice-free.
  const catalogFailedRef = useRef(false);
  if (catalogUnavailable) {
    catalogFailedRef.current = true;
  } else if (!catalogIsPending) {
    catalogFailedRef.current = false;
  }
  const noticeFacts = {
    catalogUnavailable: catalogUnavailable || (catalogIsPending && catalogFailedRef.current),
    catalogIsPending,
    catalogProvidersEmpty,
    providersEmpty,
  };
  const noticeKey = providerDataNotice(noticeFacts);
  const notice = noticeKey === null ? null : t(noticeKey);
  const onDraftChange = (next: ModelAccessDraft) => {
    if (!canEdit || saving) {
      return;
    }
    clearWhere(() => true);
    touchedRef.current = true;
    setForm(previous => ({ ...previous, draft: next }));
    formDraft.save(formEdits({ baseline, draft: next }));
  };

  const onSave = async () => {
    // The disabled control already refuses a viewer's press; this guard keeps a
    // stale one from reaching the mutation.
    if (cannotSave) {
      return;
    }
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    try {
      const result = await save.mutateAsync({
        organizationId,
        ...(savePayload.providerAllowList === undefined
          ? {}
          : { provider_allow_list: [...savePayload.providerAllowList] }),
        ...(savePayload.modelChanges === undefined
          ? {}
          : {
              model_changes: {
                enable: [...savePayload.modelChanges.enable],
                disable: [...savePayload.modelChanges.disable],
              },
            }),
      });
      if (!attempt.owns()) {
        return;
      }
      // The server may classify unseen models while applying our changes. If
      // the membership refetch has already landed, its newer key wins on render.
      const saved = initialDraft(result.settings, providers, modelIds);
      setForm({ syncedKey: serverKey, baseline: saved, draft: saved });
      // The draft became the saved policy; nothing is left to restore.
      restoredRef.current = true;
      formDraft.clear();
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
    blockingIssue,
  });

  return (
    <View className="flex-1">
      {/* The inset rides on this wrapper: inline padding on the padded block
          would replace the page gutter its class draws. */}
      <View style={sideInsetStyle}>
        <View className="gap-3 px-4 pt-3">
          {/* The warning tile marks missing data; the message takes the body
            ink, because the muted neutral fails body-text contrast on it. */}
          {notice === null || tab === 'auto-routing' ? null : (
            <View className="flex-row items-center gap-3 rounded-xl border border-warn-tile-border bg-warn-tile-bg px-3 py-2">
              <Text className="flex-1 text-foreground">{notice}</Text>
              <Button
                variant="outline"
                size="sm"
                loading={catalogIsFetching}
                onPress={onRetryCatalog}
              >
                <Text>{t('common.retry')}</Text>
              </Button>
            </View>
          )}
          <SegmentedControl
            options={[
              { value: 'models' as const, label: t('organizationModelAccess.tabModels') },
              { value: 'providers' as const, label: t('organizationModelAccess.tabProviders') },
              { value: 'gateways' as const, label: t('organizationModelAccess.tabGateways') },
              {
                value: 'auto-routing' as const,
                label: t('organizationModelAccess.autoRouting'),
              },
            ]}
            value={tab}
            onChange={nextTab => {
              // A save in flight owns the screen so its spinner and any failure
              // stay visible on the tab that started it.
              if (saving) {
                return;
              }
              // A tab change is the person looking elsewhere: a draft that lands
              // after it must not move the lists under the tab they chose. A
              // viewer has no edits of their own on the form, because the lists
              // show the saved policy either way, so looking at another tab is
              // not the person touching anything: marking the form touched would
              // keep a stored draft from being adopted if the role arrives later
              // in the same mount, and the person's next edit would overwrite it.
              if (canEdit) {
                touchedRef.current = true;
              }
              setTab(nextTab);
            }}
            disabled={saving}
            accessibilityLabel={t('organization.settingsOnWeb.providersAndModels')}
          />
          {tab === 'auto-routing' || canEdit ? null : (
            <Text variant="caption">{t('organizationModelAccess.readOnly')}</Text>
          )}
          {/* The buttons keep their place while the draft is clean, so a save
            that settles never moves the list below them. */}
          {tab === 'auto-routing' ? null : (
            <View className="flex-row items-center gap-2">
              <View className="min-h-5 flex-1 justify-center">
                <AccessibleStatus
                  message={statusMessage}
                  tone={feedback.status === 'failed' ? 'error' : 'status'}
                  className="text-sm"
                />
              </View>
              <Button
                variant="outline"
                size="sm"
                disabled={!dirty || saving}
                onPress={() => {
                  clearWhere(() => true);
                  // Cancel is a deliberate discard: the stored copy goes with the
                  // screen's, or a language-direction reload would restore exactly
                  // the edits the person just threw away.
                  touchedRef.current = true;
                  formDraft.clear();
                  setForm(previous => ({ ...previous, draft: previous.baseline }));
                }}
              >
                <Text>{t('common.cancel')}</Text>
              </Button>
              <Button
                size="sm"
                loading={saving}
                disabled={cannotSave}
                onPress={() => void onSave()}
              >
                <Text>{t('common.save')}</Text>
              </Button>
            </View>
          )}
        </View>
      </View>

      {tab === 'models' ? (
        <ModelAllowList
          models={rows}
          draft={draft}
          onChange={onDraftChange}
          disabled={!canEdit || saving}
          onModelPress={model => {
            setDetailsModel(model);
          }}
        />
      ) : null}
      {/* An empty row set shows the screen-level notice above instead of a list
          whose only row would be a misleading empty-policy message. */}
      {tab === 'providers' && !providersEmpty ? (
        <View className="flex-1">
          {/* The refusal under the tabs carries this sentence only while no
              failure owns that line: a failed save shows its own message, so the
              caption stays to keep the read-only explanation on screen. */}
          {providerRowsIncomplete &&
          !catalogIsPending &&
          !(savePayload.kind === 'provider-catalog-unavailable' && feedback.status !== 'failed') ? (
            // The inset rides on this wrapper: an inline padding on the text
            // would replace the page gutter its class draws.
            <View style={sideInsetStyle}>
              <Text variant="caption" className="px-4 pb-2">
                {t('organizationModelAccess.providersNeedCatalog')}
              </Text>
            </View>
          ) : null}
          <ProviderAllowList
            providers={providers}
            names={providerNames}
            draft={draft}
            onChange={onDraftChange}
            disabled={!canEdit || saving || providerRowsIncomplete}
          />
        </View>
      ) : null}
      {tab === 'gateways' ? (
        <GatewaySettingsSection
          organizationId={organizationId}
          canManageBilling={canManageBilling}
          settings={gateway}
          isError={gatewayIsError}
          isFetching={gatewayIsFetching}
          canEdit={canEdit}
          onRetry={onRetryGateway}
        />
      ) : null}
      {tab === 'auto-routing' ? (
        <AutoRoutingHandoffSection
          organizationId={organizationId}
          canEditBilling={canManageBilling}
        />
      ) : null}
      <ModelDetailsSheet
        model={detailsModel}
        availableModels={models}
        providerDetails={providerDetails}
        providerDetailsIsPending={providerDetailsIsPending}
        providerDetailsIsError={providerDetailsIsError}
        providerDetailsIsFetching={providerDetailsIsFetching}
        onRetryProviderDetails={onRetryProviderDetails}
        showGatewayAvailability={gateway !== undefined}
        disabled={!canEdit || saving}
        modelEnabled={
          detailsModel === null
            ? false
            : detailsModel.exempt === true || draft.modelAllowList.includes(detailsModel.id)
        }
        modelExempt={detailsModel?.exempt === true}
        enabledProviderSlugs={enabledProviderSlugs}
        onToggleModel={nextAllowed => {
          if (detailsModel === null || detailsModel.exempt === true) {
            return;
          }
          onDraftChange(toggleModel(draft, detailsModel.id, nextAllowed));
        }}
        onToggleProvider={(providerSlug, nextEnabled) => {
          onDraftChange(toggleProvider(draft, providerSlug, nextEnabled));
        }}
        onClose={() => {
          setDetailsModel(null);
        }}
      />
      {guard.dialog}
    </View>
  );
}
