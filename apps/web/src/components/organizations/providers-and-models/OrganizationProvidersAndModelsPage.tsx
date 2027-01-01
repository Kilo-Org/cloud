'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  useOrganizationWithMembers,
  useUpdateOrganizationSettings,
} from '@/app/api/organizations/hooks';
import {
  useOpenRouterModels,
  useOpenRouterModelsAndProviders,
} from '@/lib/hooks/use-openrouter-models';
import {
  getSnapshotModelVariantId,
  normalizeModelId,
} from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { OrganizationAdminContextProvider } from '../OrganizationContextWrapper';
import { useUserOrganizationRole } from '../OrganizationContext';
import { SetPageTitle } from '@/components/SetPageTitle';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { headquartersOptions } from './ProviderCountry';
import { buildProviderRows } from './providerRows';
import { buildModelRoutePolicies } from './modelRoutePolicies';
import { compareModelRows } from './modelOrder';
import { filterModelRows, filterProviderRows, matchesPolicyFilters } from './policyFilters';
import {
  ModelSelectionDialogFooter,
  ModelSelectionStatusBar,
} from '@/components/models/ModelSelectionStatusBar';
import { toast } from 'sonner';
import { ModelsTab } from '@/components/organizations/providers-and-models/ModelsTab';
import { ProvidersTab } from '@/components/organizations/providers-and-models/ProvidersTab';
import { ModelDetailsDialog } from '@/components/organizations/providers-and-models/ModelDetailsDialog';
import { ProviderDetailsDialog } from '@/components/organizations/providers-and-models/ProviderDetailsDialog';
import type {
  ModelRoutePolicy,
  ModelRow,
  ProviderModelRow,
  ProviderOffering,
  ProviderRow,
} from '@/components/organizations/providers-and-models/providersAndModels.types';
import { useProvidersAndModelsAllowListsState } from '@/components/organizations/providers-and-models/useProvidersAndModelsAllowListsState';
import { modelSelectionFromSettings } from '@kilocode/app-shared/organizations/model-access';
import { usePreferredModels } from '@/components/shared/usePreferredModels';
import { CustomRoutersCard } from '@/components/auto-routing/CustomRoutersCard';
import { ClassifierBlockNotice } from '@/components/auto-routing/ClassifierBlockNotice';
import { AutoRoutingModeCard } from '@/components/auto-routing/AutoRoutingModeCard';
import { getOfferingDataPolicy } from '@/components/organizations/providers-and-models/offeringDataPolicy';
import {
  getOfferingPricing,
  getOfferingRegionalPrices,
} from '@/components/organizations/providers-and-models/offeringPricing';
import {
  KILO_BYOK_ONLY_OFFERING_DESCRIPTION,
  kiloByokOnlyOfferings,
  NO_KILO_BYOK_ONLY_OFFERINGS,
} from '@/components/organizations/providers-and-models/kilo-byok-only-offerings';
import {
  canManageOrganization,
  canManageOrganizationBilling,
} from '@kilocode/app-shared/organizations';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { AdvancedPoliciesTab } from '@/components/organizations/providers-and-models/AdvancedPoliciesTab';
import {
  accountQueryRetryDelay,
  retryTransientAccountQuery,
} from '@/components/profile/account-query-retry';

type Props = {
  organizationId: string;
  role: OrganizationRole;
  initialOrganization?: Pick<Organization, 'plan' | 'settings'>;
};

const NO_ROUTE_POLICIES: ReadonlyMap<string, ModelRoutePolicy> = new Map();

function OrganizationAutoRouting({
  organizationId,
  visible = true,
}: {
  organizationId: string;
  visible?: boolean;
}) {
  const readonly = !canManageOrganizationBilling(useUserOrganizationRole());
  return (
    <div className="space-y-6">
      {visible && <ClassifierBlockNotice organizationId={organizationId} />}
      <AutoRoutingModeCard organizationId={organizationId} readonly={readonly} />
      <CustomRoutersCard organizationId={organizationId} readonly={readonly} />
    </div>
  );
}

export function OrganizationProvidersAndModelsPage({
  organizationId,
  role,
  initialOrganization,
}: Props) {
  const { data: organizationData } = useOrganizationWithMembers(organizationId);
  const organization = organizationData ?? initialOrganization;
  if (!organization) return null;

  const isEnterprise = organization.plan === 'enterprise';
  return (
    <OrganizationAdminContextProvider role={role}>
      <div className="flex w-full flex-col gap-y-8">
        <SetPageTitle title={isEnterprise ? 'Providers & Models' : 'Auto routing'} />
        {isEnterprise ? (
          <EnterpriseModelAccess organizationId={organizationId} settings={organization.settings} />
        ) : (
          <OrganizationAutoRouting organizationId={organizationId} />
        )}
      </div>
    </OrganizationAdminContextProvider>
  );
}

function EnterpriseModelAccess({
  organizationId,
  settings,
}: {
  organizationId: string;
  settings: OrganizationSettings;
}) {
  const canEdit = canManageOrganization(useUserOrganizationRole());
  const updateOrganizationSettings = useUpdateOrganizationSettings();
  // Mount the auto-routing tab lazily on first activation so it is not part of
  // the initial render, but keep it mounted afterward so in-progress drafts in
  // AutoRoutingModeCard survive tab switches.
  const [autoRoutingTabMounted, setAutoRoutingTabMounted] = useState(false);
  const [activeTab, setActiveTab] = useState('models');
  const canEditLists = canEdit && !updateOrganizationSettings.isPending;

  const trpc = useTRPC();
  const { data: gateway } = useQuery(
    trpc.organizations.settings.getGatewaySettings.queryOptions(
      { organizationId },
      {
        trpc: { context: { skipBatch: true } },
        retry: retryTransientAccountQuery,
        retryDelay: accountQueryRetryDelay,
      }
    )
  );
  const gatewaySettings = gateway?.available ? gateway : undefined;
  const {
    data: kiloByokOnlyProviderRules,
    isError: isByokRulesError,
    refetch: refetchByokRules,
  } = useQuery(
    trpc.organizations.settings.getKiloByokOnlyProviderRules.queryOptions(
      { organizationId },
      {
        trpc: { context: { skipBatch: true } },
        retry: retryTransientAccountQuery,
        retryDelay: accountQueryRetryDelay,
      }
    )
  );
  const hasByokRules = kiloByokOnlyProviderRules !== undefined;
  const isKiloByokOnlyOffering = useMemo(
    () =>
      kiloByokOnlyProviderRules
        ? kiloByokOnlyOfferings(kiloByokOnlyProviderRules.rules)
        : NO_KILO_BYOK_ONLY_OFFERINGS,
    [kiloByokOnlyProviderRules]
  );
  const showGatewayAvailability = gatewaySettings !== undefined;
  // Once loaded, gateway settings win even when null: the organization may be stale after a change.
  const dataRegion = (gateway ? gatewaySettings?.data_region : settings.data_region) ?? null;
  const disableNewModels =
    gatewaySettings?.disable_new_models ?? settings.disable_new_models ?? false;
  const {
    models: openRouterModels,
    providers: openRouterProviders,
    isLoading: isOpenRouterLoading,
    refetch: refetchCatalog,
  } = useOpenRouterModelsAndProviders();

  const { state, actions, selectors, dispatch } = useProvidersAndModelsAllowListsState({
    openRouterModels,
    openRouterProviders,
  });

  const modelDetailsTriggerRef = useRef<HTMLElement | null>(null);
  const providerDetailsTriggerRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const captureActiveElement = useCallback((): HTMLElement | null => {
    const activeElement = document.activeElement;
    return activeElement instanceof HTMLElement ? activeElement : null;
  }, []);
  const handleOpenModelDetails = useCallback(
    (modelId: string) => {
      modelDetailsTriggerRef.current = captureActiveElement();
      actions.setInfoModelId(modelId);
    },
    [actions, captureActiveElement]
  );
  const handleOpenProviderDetails = useCallback(
    (providerSlug: string) => {
      providerDetailsTriggerRef.current = captureActiveElement();
      actions.setInfoProviderSlug(providerSlug);
    },
    [actions, captureActiveElement]
  );

  const preferredModels = usePreferredModels();
  const preferredIndexByModelId = useMemo(() => {
    const index = new Map<string, number>();
    for (let i = 0; i < preferredModels.length; i++) {
      const modelId = normalizeModelId(preferredModels[i]);
      index.set(modelId, i);
    }
    return index;
  }, [preferredModels]);

  const providerIndex = selectors.modelProvidersIndex;

  const modelRows = useMemo((): ModelRow[] => {
    const rows: ModelRow[] = [];
    for (const model of openRouterModels) {
      const normalizedModelId = normalizeModelId(model.slug);
      const providerSlugs = providerIndex.get(normalizedModelId);

      rows.push({
        modelId: normalizedModelId,
        modelName: model.name,
        providerSlugs: providerSlugs ? [...providerSlugs].sort() : [],
        preferredIndex: preferredIndexByModelId.get(normalizedModelId),
      });
    }

    rows.sort(compareModelRows);
    return rows;
  }, [openRouterModels, preferredIndexByModelId, providerIndex]);

  const loadAllowLists = useCallback(
    (saved: OrganizationSettings, type: 'INIT_FROM_SERVER' | 'REFRESH_FROM_SERVER') => {
      dispatch({
        type,
        models: modelSelectionFromSettings(saved, selectors.allModelIds),
        providerAllowList: saved.provider_allow_list ?? selectors.allProviderSlugsWithEndpoints,
      });
    },
    [dispatch, selectors.allModelIds, selectors.allProviderSlugsWithEndpoints]
  );

  useEffect(() => {
    // An empty or failed fetch cannot initialize the catalog-minus-denials fallback.
    if (!selectors.allModelIds.length) return;
    loadAllowLists(
      {
        ...settings,
        disable_new_models: disableNewModels,
      },
      'REFRESH_FROM_SERVER'
    );
  }, [disableNewModels, loadAllowLists, settings, selectors.allModelIds.length]);

  const enabledProviderSlugs = selectors.enabledProviderSlugs;
  const allowedModelIds = selectors.allowedModelIds;
  const pendingAutoEnable = selectors.pendingAutoEnable;

  const isLoading = isOpenRouterLoading || state.status !== 'ready';
  const isProvidersLoading = isLoading;
  const hasUnsavedChanges = canEdit && selectors.hasUnsavedChanges;

  const handleToggleProviderEnabled = useCallback(
    (providerSlug: string, nextEnabled: boolean) => {
      if (!canEditLists) return;
      actions.toggleProvider({ providerSlug, nextEnabled });
    },
    [actions, canEditLists]
  );

  const handleToggleModelAllowed = useCallback(
    (modelId: string, nextAllowed: boolean) => {
      if (!canEditLists) return;
      actions.setModelsAllowed({ modelIds: [modelId], nextAllowed });
    },
    [actions, canEditLists]
  );

  const handleSetModelsAllowed = useCallback(
    (modelIds: ReadonlyArray<string>, nextAllowed: boolean) => {
      if (!canEditLists) return;
      actions.setModelsAllowed({ modelIds, nextAllowed });
    },
    [actions, canEditLists]
  );

  const handleCancelChanges = useCallback(() => {
    if (!canEditLists) return;
    actions.resetToInitial();
  }, [actions, canEditLists]);

  const handleSaveChanges = useCallback(async () => {
    if (!hasUnsavedChanges || !canEditLists) return;
    if (state.status !== 'ready') return;

    const { modelChanges, providerChanges } = selectors;
    try {
      const result = await updateOrganizationSettings.mutateAsync({
        organizationId,
        // The server applies only the models this page changed.
        ...(modelChanges ? { model_changes: modelChanges } : {}),
        ...(providerChanges ? { provider_allow_list: providerChanges } : {}),
      });

      // Saving can also classify unseen models or preserve changes from another admin.
      loadAllowLists(result.settings, 'INIT_FROM_SERVER');
      toast.success('Model and provider access saved');
    } catch {
      toast.error('Could not save model and provider access. Try again.');
    }
  }, [
    canEditLists,
    hasUnsavedChanges,
    loadAllowLists,
    organizationId,
    selectors,
    state,
    updateOrganizationSettings,
  ]);

  const routePolicyByModelId = useMemo(
    () =>
      // Without the rules a protection could be shown for a route that only takes the organization's key.
      kiloByokOnlyProviderRules
        ? buildModelRoutePolicies(openRouterProviders, enabledProviderSlugs, isKiloByokOnlyOffering)
        : NO_ROUTE_POLICIES,
    [enabledProviderSlugs, isKiloByokOnlyOffering, kiloByokOnlyProviderRules, openRouterProviders]
  );

  const filteredModelRows = useMemo((): ModelRow[] => {
    return filterModelRows(modelRows, {
      search: state.modelSearch,
      selectedOnly: state.modelSelectedOnly,
      isSelected: row => allowedModelIds.has(row.modelId),
      matchesPolicy: row => {
        const policy = routePolicyByModelId.get(row.modelId);
        return matchesPolicyFilters(
          {
            // Without an enabled provider the row shows dashes, and there is no route to classify.
            noTraining: hasByokRules ? (policy?.noTraining ?? false) : undefined,
            zdr: hasByokRules ? (policy?.zdr ?? false) : undefined,
            inferenceRegions: hasByokRules ? (policy?.inferenceRegions ?? []) : undefined,
            requirements: policy && {
              ...policy,
              openRouterRequired: showGatewayAvailability && policy.openRouterRequired,
            },
          },
          state.modelFilters
        );
      },
    });
  }, [
    allowedModelIds,
    hasByokRules,
    modelRows,
    routePolicyByModelId,
    showGatewayAvailability,
    state.modelFilters,
    state.modelSearch,
    state.modelSelectedOnly,
  ]);

  const infoModel = useMemo((): ModelRow | null => {
    if (!state.infoModelId) return null;
    const row = modelRows.find(r => r.modelId === state.infoModelId);
    return row ?? null;
  }, [modelRows, state.infoModelId]);

  const infoBaseModel = useMemo(() => {
    if (!infoModel) return null;

    const model = openRouterModels.find(m => normalizeModelId(m.slug) === infoModel.modelId);
    return model ?? null;
  }, [infoModel, openRouterModels]);

  const { data: catalog } = useOpenRouterModels(infoModel !== null);
  const infoContextLength = useMemo(() => {
    if (!infoModel || !catalog) return null;
    // Policy rows group variants. Prefer the bare ID, or a shared window if only variants exist.
    const variants = new Set<number>();
    for (const model of catalog.data) {
      if (model.context_length <= 0) continue;
      if (model.id === infoModel.modelId) return model.context_length;
      if (normalizeModelId(model.id) === infoModel.modelId) variants.add(model.context_length);
    }
    return variants.size === 1 ? [...variants][0] : null;
  }, [catalog, infoModel]);

  const infoOfferings = useMemo((): ProviderOffering[] => {
    if (!infoModel) return [];

    const offerings: ProviderOffering[] = [];
    for (const provider of openRouterProviders) {
      const model = provider.models.find(
        m => m.endpoint && normalizeModelId(m.slug) === infoModel.modelId
      );
      if (!model || !model.endpoint) continue;

      const providerSlug = normalizeInferenceProviderId(provider.slug);
      const kiloByokOnly =
        !provider.byokOnly &&
        isKiloByokOnlyOffering(getSnapshotModelVariantId(model), providerSlug);
      offerings.push({
        providerSlug,
        providerDisplayName: provider.displayName,
        providerIcon: provider.icon,
        ...getOfferingDataPolicy(provider, model),
        byokOnly: provider.byokOnly || kiloByokOnly,
        openRouterRequired: model.endpoint.openrouter_required === true,
        ...(kiloByokOnly && { byokOnlyDescription: KILO_BYOK_ONLY_OFFERING_DESCRIPTION }),
        inferenceRegions: model.endpoint.vercel_inference_regions ?? [],
        regionalPrices: getOfferingRegionalPrices(model.endpoint, model.output_modalities),
        ...getOfferingPricing(model.endpoint.pricing, model.output_modalities),
      });
    }

    offerings.sort((a, b) => a.providerDisplayName.localeCompare(b.providerDisplayName));
    return offerings;
  }, [infoModel, openRouterProviders, isKiloByokOnlyOffering]);

  const enabledModelCountByProviderSlug = useMemo(() => {
    const map = new Map<string, number>();

    for (const provider of openRouterProviders) {
      let count = 0;
      for (const model of provider.models) {
        if (!model.endpoint) continue;
        if (allowedModelIds.has(normalizeModelId(model.slug))) {
          count++;
        }
      }
      map.set(normalizeInferenceProviderId(provider.slug), count);
    }

    return map;
  }, [allowedModelIds, openRouterProviders]);

  const providerRows = useMemo(
    () =>
      buildProviderRows(
        openRouterProviders,
        normalizeInferenceProviderId,
        isKiloByokOnlyOffering,
        // Pending models turn on without another decision here, so their policy already counts.
        new Set([...allowedModelIds, ...pendingAutoEnable])
      ),
    [allowedModelIds, isKiloByokOnlyOffering, openRouterProviders, pendingAutoEnable]
  );

  const providerHeadquartersOptions = useMemo(
    () => headquartersOptions(providerRows),
    [providerRows]
  );

  const filteredProviderRows = useMemo((): ProviderRow[] => {
    return filterProviderRows(providerRows, {
      search: state.providerSearch,
      filters: state.providerFilters,
      headquarters: state.providerHeadquartersFilter,
      selectedOnly: state.enabledProvidersOnly,
      isSelected: row => enabledProviderSlugs.has(row.providerSlug),
      hasByokRules,
      showOpenRouterRequired: showGatewayAvailability,
    });
  }, [
    enabledProviderSlugs,
    hasByokRules,
    showGatewayAvailability,
    state.enabledProvidersOnly,
    state.providerHeadquartersFilter,
    state.providerFilters,
    providerRows,
    state.providerSearch,
  ]);

  const infoProvider = useMemo((): ProviderRow | null => {
    if (!state.infoProviderSlug) return null;
    const row = providerRows.find(r => r.providerSlug === state.infoProviderSlug);
    return row ?? null;
  }, [providerRows, state.infoProviderSlug]);

  const infoProviderSlug = infoProvider?.providerSlug ?? null;
  const infoProviderModels = useMemo((): ProviderModelRow[] => {
    if (!infoProviderSlug) return [];
    const provider = openRouterProviders.find(
      p => normalizeInferenceProviderId(p.slug) === infoProviderSlug
    );
    if (!provider) return [];

    const rows: ProviderModelRow[] = [];
    for (const model of provider.models) {
      if (!model.endpoint) continue;
      const normalizedModelId = normalizeModelId(model.slug);
      const variantId = getSnapshotModelVariantId(model);
      rows.push({
        modelId: normalizedModelId,
        variantId,
        modelName: model.name,
        preferredIndex: preferredIndexByModelId.get(normalizedModelId),
        openRouterRequired: model.endpoint.openrouter_required === true,
        kiloByokOnly: isKiloByokOnlyOffering(variantId, infoProviderSlug),
        inferenceRegions: model.endpoint.vercel_inference_regions ?? [],
        regionalPrices: getOfferingRegionalPrices(model.endpoint, model.output_modalities),
        ...getOfferingPricing(model.endpoint.pricing, model.output_modalities),
        ...getOfferingDataPolicy(provider, model),
      });
    }

    rows.sort(compareModelRows);

    return rows;
  }, [infoProviderSlug, isKiloByokOnlyOffering, openRouterProviders, preferredIndexByModelId]);

  const changeActions = {
    isSaving: updateOrganizationSettings.isPending,
    selectedProvidersCount: enabledProviderSlugs.size,
    selectedModelsCount: allowedModelIds.size,
    onSave: handleSaveChanges,
    onCancel: handleCancelChanges,
  };
  const dialogFooter = canEdit ? (
    <ModelSelectionDialogFooter hasUnsavedChanges={hasUnsavedChanges} {...changeActions} />
  ) : null;
  const catalogUnavailable =
    !isOpenRouterLoading && selectors.allModelIds.length === 0 ? (
      <div className="flex items-center gap-3" role="alert">
        Unable to load the model catalog.
        <Button variant="outline" size="sm" onClick={() => void refetchCatalog()}>
          Retry
        </Button>
      </div>
    ) : null;

  return (
    <div ref={contentRef} tabIndex={-1} className="flex w-full flex-col gap-y-8 outline-none">
      {isByokRulesError && !kiloByokOnlyProviderRules && (
        <div className="flex flex-wrap items-center gap-3 text-sm" role="alert">
          Unable to load which models need your own API key (BYOK). Privacy details are hidden and
          some BYOK labels may be missing.
          <Button variant="outline" size="sm" onClick={() => void refetchByokRules()}>
            Retry
          </Button>
        </div>
      )}
      <Tabs
        defaultValue="models"
        // Lets the end of the page scroll clear of the fixed status bar.
        className={hasUnsavedChanges ? 'pb-40' : undefined}
        onValueChange={value => {
          setActiveTab(value);
          if (value === 'auto-routing') setAutoRoutingTabMounted(true);
        }}
      >
        {/* Each row's touch target extends outward, to at least 44px, without overlapping the other row. */}
        <TabsList className="w-fit max-sm:grid max-sm:h-auto max-sm:w-full max-sm:grid-cols-2 max-sm:*:relative max-sm:*:min-h-9 max-sm:*:after:absolute max-sm:*:after:inset-x-0 max-sm:*:after:-top-2.25 max-sm:*:after:bottom-0 max-sm:*:nth-[n+3]:after:top-0 max-sm:*:nth-[n+3]:after:-bottom-2.25">
          <TabsTrigger value="models">Models</TabsTrigger>
          <TabsTrigger value="providers">Providers</TabsTrigger>
          <TabsTrigger value="auto-routing">Auto routing</TabsTrigger>
          {gatewaySettings && (
            <TabsTrigger value="advanced-policies">Advanced policies</TabsTrigger>
          )}
        </TabsList>

        <TabsContent value="models" className="mt-6">
          {catalogUnavailable ?? (
            <ModelsTab
              isLoading={isLoading}
              canEdit={canEdit}
              isSaving={updateOrganizationSettings.isPending}
              search={state.modelSearch}
              enabledOnly={state.modelSelectedOnly}
              onSearchChange={actions.setModelSearch}
              onEnabledOnlyChange={actions.setModelSelectedOnly}
              filters={state.modelFilters}
              onFiltersChange={actions.setModelFilters}
              allowedModelIds={allowedModelIds}
              pendingAutoEnable={selectors.pendingAutoEnable}
              enabledProviderSlugs={enabledProviderSlugs}
              filteredModelRows={filteredModelRows}
              routePolicyByModelId={routePolicyByModelId}
              showRegions={showGatewayAvailability}
              showOpenRouterRequired={showGatewayAvailability}
              onToggleModelAllowed={handleToggleModelAllowed}
              onSetModelsAllowed={handleSetModelsAllowed}
              onOpenModelDetails={handleOpenModelDetails}
              newModelsDisabledByDefault={disableNewModels}
            />
          )}
        </TabsContent>

        <TabsContent value="providers" className="mt-6">
          {catalogUnavailable ?? (
            <ProvidersTab
              showOpenRouterRequired={showGatewayAvailability}
              isLoading={isProvidersLoading}
              canEdit={canEdit}
              isSaving={updateOrganizationSettings.isPending}
              search={state.providerSearch}
              enabledOnly={state.enabledProvidersOnly}
              filters={state.providerFilters}
              providerHeadquartersFilter={state.providerHeadquartersFilter}
              providerHeadquartersOptions={providerHeadquartersOptions}
              filteredProviderRows={filteredProviderRows}
              enabledProviderSlugs={enabledProviderSlugs}
              enabledModelCountByProviderSlug={enabledModelCountByProviderSlug}
              onSearchChange={actions.setProviderSearch}
              onEnabledOnlyChange={actions.setEnabledProvidersOnly}
              onFiltersChange={actions.setProviderFilters}
              onProviderHeadquartersFilterChange={actions.setProviderHeadquartersFilter}
              onToggleProviderEnabled={handleToggleProviderEnabled}
              onSetProvidersEnabled={(providerSlugs, nextEnabled) => {
                if (canEditLists)
                  dispatch({ type: 'SET_PROVIDERS_ENABLED', providerSlugs, nextEnabled });
              }}
              onOpenProviderDetails={handleOpenProviderDetails}
            />
          )}
        </TabsContent>

        <TabsContent
          value="auto-routing"
          forceMount={autoRoutingTabMounted ? true : undefined}
          className="mt-6 data-[state=inactive]:hidden"
        >
          <OrganizationAutoRouting
            organizationId={organizationId}
            visible={activeTab === 'auto-routing'}
          />
        </TabsContent>

        {gatewaySettings && (
          <TabsContent value="advanced-policies" className="mt-6">
            <AdvancedPoliciesTab
              organizationId={organizationId}
              canEdit={canEdit}
              settings={gatewaySettings}
              dataCollection={settings.data_collection ?? null}
            />
          </TabsContent>
        )}
      </Tabs>

      <ModelDetailsDialog
        showGatewayAvailability={showGatewayAvailability}
        dataRegion={dataRegion}
        open={state.infoModelId !== null}
        canEdit={canEditLists}
        infoModel={infoModel}
        infoBaseModel={
          infoBaseModel
            ? {
                description: infoBaseModel.description,
                context_length: infoContextLength,
                author: infoBaseModel.author,
                input_modalities: infoBaseModel.input_modalities,
                output_modalities: infoBaseModel.output_modalities,
              }
            : null
        }
        offerings={infoOfferings}
        allowedModelIds={allowedModelIds}
        enabledProviderSlugs={enabledProviderSlugs}
        onToggleModelAllowed={handleToggleModelAllowed}
        onToggleProviderEnabled={handleToggleProviderEnabled}
        onClose={() => actions.setInfoModelId(null)}
        onCloseAutoFocus={event => {
          event.preventDefault();
          const trigger = modelDetailsTriggerRef.current;
          modelDetailsTriggerRef.current = null;
          // Toggling Enabled with "Show enabled only" active can unmount the row
          // that opened the dialog, so fall back to the stable page container.
          if (trigger?.isConnected) {
            trigger.focus();
          } else {
            contentRef.current?.focus();
          }
        }}
        footer={dialogFooter}
      />

      <ProviderDetailsDialog
        showGatewayAvailability={showGatewayAvailability}
        dataRegion={dataRegion}
        open={state.infoProviderSlug !== null}
        canEdit={canEditLists}
        infoProvider={infoProvider}
        enabledProviderSlugs={enabledProviderSlugs}
        infoProviderModels={infoProviderModels}
        allowedModelIds={allowedModelIds}
        pendingAutoEnable={selectors.pendingAutoEnable}
        onToggleProviderEnabled={handleToggleProviderEnabled}
        onToggleModelAllowed={handleToggleModelAllowed}
        onSetModelsAllowed={handleSetModelsAllowed}
        onClose={() => actions.setInfoProviderSlug(null)}
        onCloseAutoFocus={event => {
          event.preventDefault();
          const trigger = providerDetailsTriggerRef.current;
          providerDetailsTriggerRef.current = null;
          if (trigger?.isConnected) {
            trigger.focus();
          } else {
            contentRef.current?.focus();
          }
        }}
        footer={dialogFooter}
      />

      <ModelSelectionStatusBar
        isVisible={
          hasUnsavedChanges && state.infoModelId === null && state.infoProviderSlug === null
        }
        {...changeActions}
      />
    </div>
  );
}
