'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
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
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { OrganizationAdminContextProvider } from '../OrganizationContextWrapper';
import { useUserOrganizationRole } from '../OrganizationContext';
import { OrganizationPageHeader } from '../OrganizationPageHeader';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { providerLocations, sortedCountries } from './ProviderCountry';
import { buildProviderRows } from './providerRows';
import { ModelSelectionStatusBar } from '@/components/models/ModelSelectionStatusBar';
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
import {
  useProvidersAndModelsAllowListsState,
  type ProviderPolicyFilter,
} from '@/components/organizations/providers-and-models/useProvidersAndModelsAllowListsState';
import { modelSelectionFromSettings } from '@kilocode/app-shared/organizations/model-access';
import { usePreferredModels } from '@/components/shared/usePreferredModels';
import { CustomRoutersCard } from '@/components/auto-routing/CustomRoutersCard';
import { AutoRoutingModeCard } from '@/components/auto-routing/AutoRoutingModeCard';
import { getOfferingDataPolicy } from '@/components/organizations/providers-and-models/offeringDataPolicy';
import { getOfferingPricing } from '@/components/organizations/providers-and-models/offeringPricing';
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

type Props = {
  organizationId: string;
  role: OrganizationRole;
  initialOrganization?: Pick<Organization, 'plan' | 'settings'>;
};

function OrganizationAutoRouting({ organizationId }: { organizationId: string }) {
  const readonly = !canManageOrganizationBilling(useUserOrganizationRole());
  return (
    <div className="space-y-6">
      <AutoRoutingModeCard organizationId={organizationId} readonly={readonly} />
      <CustomRoutersCard organizationId={organizationId} readonly={readonly} />
    </div>
  );
}

type RecommendedThenSourceIndexSortKey = {
  preferredIndex: number | undefined;
  sourceIndex: number;
};

function compareRecommendedThenSourceIndex(
  a: RecommendedThenSourceIndexSortKey,
  b: RecommendedThenSourceIndexSortKey
): number {
  if (a.preferredIndex !== undefined && b.preferredIndex === undefined) return -1;
  if (a.preferredIndex === undefined && b.preferredIndex !== undefined) return 1;

  if (a.preferredIndex !== undefined && b.preferredIndex !== undefined) {
    return a.preferredIndex - b.preferredIndex;
  }

  return a.sourceIndex - b.sourceIndex;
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
        <OrganizationPageHeader
          organizationId={organizationId}
          title={isEnterprise ? 'Providers & Models' : 'Auto routing'}
          showBackButton={false}
        />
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
  const canEditLists = canEdit && !updateOrganizationSettings.isPending;

  const trpc = useTRPC();
  const { data: gateway } = useQuery(
    trpc.organizations.settings.getGatewaySettings.queryOptions({ organizationId })
  );
  const gatewaySettings = gateway?.available ? gateway : undefined;
  const { data: kiloByokOnlyProviderRules } = useQuery(
    trpc.organizations.settings.getKiloByokOnlyProviderRules.queryOptions({ organizationId })
  );
  const isKiloByokOnlyOffering = useMemo(
    () =>
      kiloByokOnlyProviderRules
        ? kiloByokOnlyOfferings(kiloByokOnlyProviderRules.rules)
        : NO_KILO_BYOK_ONLY_OFFERINGS,
    [kiloByokOnlyProviderRules]
  );
  const showGatewayAvailability = gatewaySettings !== undefined;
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

      const sourceIndex = rows.length;
      rows.push({
        modelId: normalizedModelId,
        modelName: model.name,
        providerSlugs: providerSlugs ? [...providerSlugs].sort() : [],
        preferredIndex: preferredIndexByModelId.get(normalizedModelId),
        sourceIndex,
      });
    }

    // Recommended sorting:
    // 1) recommendedModels order
    // 2) otherwise preserve OpenRouter-provided order
    rows.sort(compareRecommendedThenSourceIndex);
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
        disable_new_models: gatewaySettings?.disable_new_models ?? settings.disable_new_models,
      },
      'REFRESH_FROM_SERVER'
    );
  }, [gatewaySettings?.disable_new_models, loadAllowLists, settings, selectors.allModelIds.length]);

  const enabledProviderSlugs = selectors.enabledProviderSlugs;
  const allowedModelIds = selectors.allowedModelIds;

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
      toast.success('Success! The providers and models have been updated for your organization.');
    } catch {
      toast.error('Failed to save settings. Please try again.');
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

  const filteredModelRows = useMemo((): ModelRow[] => {
    const normalizedSearch = state.modelSearch.trim().toLowerCase();

    return modelRows.filter(row => {
      if (state.modelSelectedOnly && !allowedModelIds.has(row.modelId)) {
        return false;
      }

      if (!normalizedSearch) {
        return true;
      }

      if (row.modelName.toLowerCase().includes(normalizedSearch)) {
        return true;
      }

      if (row.modelId.toLowerCase().includes(normalizedSearch)) {
        return true;
      }

      if (row.providerSlugs.some(slug => slug.toLowerCase().includes(normalizedSearch))) {
        return true;
      }

      return false;
    });
  }, [allowedModelIds, modelRows, state.modelSearch, state.modelSelectedOnly]);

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
        !provider.byokOnly && isKiloByokOnlyOffering(infoModel.modelId, providerSlug);
      offerings.push({
        providerSlug,
        providerDisplayName: provider.displayName,
        providerIcon: provider.icon,
        ...getOfferingDataPolicy(provider, model),
        byokOnly: provider.byokOnly || kiloByokOnly,
        openRouterRequired: model.endpoint.openrouter_required === true,
        ...(kiloByokOnly && { byokOnlyDescription: KILO_BYOK_ONLY_OFFERING_DESCRIPTION }),
        inferenceRegions: model.endpoint.vercel_inference_regions ?? [],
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

  const routePolicyByModelId = useMemo(() => {
    const map = new Map<string, ModelRoutePolicy>();
    for (const provider of openRouterProviders) {
      if (!enabledProviderSlugs.has(normalizeInferenceProviderId(provider.slug))) continue;
      for (const model of provider.models) {
        if (!model.endpoint) continue;
        const modelId = normalizeModelId(model.slug);
        const current = map.get(modelId);
        const policy = getOfferingDataPolicy(provider, model);
        map.set(modelId, {
          trains: current?.trains || policy.trains,
          retainsPrompts: current?.retainsPrompts || policy.retainsPrompts,
          safetyRetention: current?.safetyRetention || policy.safetyRetention,
          openRouterRequired:
            (current?.openRouterRequired ?? true) && model.endpoint.openrouter_required === true,
        });
      }
    }
    return map;
  }, [enabledProviderSlugs, openRouterProviders]);

  const byokOnlyProviderSlugs = useMemo(
    () =>
      new Set(
        openRouterProviders
          .filter(provider => provider.byokOnly)
          .map(provider => normalizeInferenceProviderId(provider.slug))
      ),
    [openRouterProviders]
  );

  const providerRows = useMemo(
    () =>
      buildProviderRows(openRouterProviders, normalizeInferenceProviderId, isKiloByokOnlyOffering),
    [isKiloByokOnlyOffering, openRouterProviders]
  );

  const providerLocationOptions = useMemo(
    () => sortedCountries(providerRows.flatMap(providerLocations)),
    [providerRows]
  );

  const filteredProviderRows = useMemo((): ProviderRow[] => {
    const normalizedSearch = state.providerSearch.trim().toLowerCase();
    return providerRows.filter(row => {
      if (state.enabledProvidersOnly && !enabledProviderSlugs.has(row.providerSlug)) {
        return false;
      }

      if (state.providerTrainsFilter !== 'all') {
        const wantsTrains = state.providerTrainsFilter === 'yes';
        if (row.trains !== wantsTrains) {
          return false;
        }
      }

      if (state.providerRetainsPromptsFilter !== 'all') {
        const wantsRetainsPrompts = state.providerRetainsPromptsFilter === 'yes';
        if (row.retainsPrompts !== wantsRetainsPrompts) {
          return false;
        }
      }

      if (state.providerLocationsFilter.length > 0) {
        const matchesLocation = providerLocations(row).some(code =>
          state.providerLocationsFilter.includes(code)
        );
        if (!matchesLocation) {
          return false;
        }
      }

      if (!normalizedSearch) {
        return true;
      }

      if (row.providerDisplayName.toLowerCase().includes(normalizedSearch)) {
        return true;
      }

      if (row.providerSlug.toLowerCase().includes(normalizedSearch)) {
        return true;
      }

      return false;
    });
  }, [
    enabledProviderSlugs,
    state.enabledProvidersOnly,
    state.providerLocationsFilter,
    state.providerRetainsPromptsFilter,
    providerRows,
    state.providerSearch,
    state.providerTrainsFilter,
  ]);

  const infoProvider = useMemo((): ProviderRow | null => {
    if (!state.infoProviderSlug) return null;
    const row = providerRows.find(r => r.providerSlug === state.infoProviderSlug);
    return row ?? null;
  }, [providerRows, state.infoProviderSlug]);

  const infoProviderModels = useMemo((): ProviderModelRow[] => {
    if (!infoProvider) return [];
    const provider = openRouterProviders.find(
      p => normalizeInferenceProviderId(p.slug) === infoProvider.providerSlug
    );
    if (!provider) return [];

    const rows: ProviderModelRow[] = [];
    for (const model of provider.models) {
      if (!model.endpoint) continue;
      const normalizedModelId = normalizeModelId(model.slug);
      const sourceIndex = rows.length;
      rows.push({
        modelId: normalizedModelId,
        modelName: model.name,
        preferredIndex: preferredIndexByModelId.get(normalizedModelId),
        sourceIndex,
        openRouterRequired: model.endpoint.openrouter_required === true,
        inferenceRegions: model.endpoint.vercel_inference_regions ?? [],
        ...getOfferingPricing(model.endpoint.pricing, model.output_modalities),
        ...getOfferingDataPolicy(provider, model),
      });
    }

    rows.sort(compareRecommendedThenSourceIndex);

    return rows;
  }, [infoProvider, openRouterProviders, preferredIndexByModelId]);

  const providerTrainsFilter: ProviderPolicyFilter = state.providerTrainsFilter;
  const providerRetainsPromptsFilter: ProviderPolicyFilter = state.providerRetainsPromptsFilter;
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
    <>
      <Tabs
        defaultValue="models"
        onValueChange={value => {
          if (value === 'auto-routing') setAutoRoutingTabMounted(true);
        }}
      >
        <TabsList className="w-fit">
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
              allowedModelIds={allowedModelIds}
              pendingAutoEnable={selectors.pendingAutoEnable}
              enabledProviderSlugs={enabledProviderSlugs}
              byokOnlyProviderSlugs={byokOnlyProviderSlugs}
              isKiloByokOnlyOffering={isKiloByokOnlyOffering}
              filteredModelRows={filteredModelRows}
              routePolicyByModelId={routePolicyByModelId}
              showOpenRouterRequired={showGatewayAvailability}
              onToggleModelAllowed={handleToggleModelAllowed}
              onSetModelsAllowed={handleSetModelsAllowed}
              onOpenModelDetails={actions.setInfoModelId}
              newModelsDisabledByDefault={gatewaySettings?.disable_new_models === true}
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
              providerTrainsFilter={providerTrainsFilter}
              providerRetainsPromptsFilter={providerRetainsPromptsFilter}
              providerLocationsFilter={state.providerLocationsFilter}
              providerLocationOptions={providerLocationOptions}
              filteredProviderRows={filteredProviderRows}
              enabledProviderSlugs={enabledProviderSlugs}
              enabledModelCountByProviderSlug={enabledModelCountByProviderSlug}
              onSearchChange={actions.setProviderSearch}
              onEnabledOnlyChange={actions.setEnabledProvidersOnly}
              onProviderTrainsFilterChange={actions.setProviderTrainsFilter}
              onProviderRetainsPromptsFilterChange={actions.setProviderRetainsPromptsFilter}
              onProviderLocationsFilterChange={actions.setProviderLocationsFilter}
              onToggleProviderEnabled={handleToggleProviderEnabled}
              onSetProvidersEnabled={(providerSlugs, nextEnabled) => {
                if (canEditLists)
                  dispatch({ type: 'SET_PROVIDERS_ENABLED', providerSlugs, nextEnabled });
              }}
              onOpenProviderDetails={actions.setInfoProviderSlug}
            />
          )}
        </TabsContent>

        <TabsContent
          value="auto-routing"
          forceMount={autoRoutingTabMounted ? true : undefined}
          className="mt-6 data-[state=inactive]:hidden"
        >
          <OrganizationAutoRouting organizationId={organizationId} />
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
      />

      <ProviderDetailsDialog
        showGatewayAvailability={showGatewayAvailability}
        open={state.infoProviderSlug !== null}
        canEdit={canEditLists}
        infoProvider={infoProvider}
        enabledProviderSlugs={enabledProviderSlugs}
        infoProviderModels={infoProviderModels}
        allowedModelIds={allowedModelIds}
        pendingAutoEnable={selectors.pendingAutoEnable}
        isKiloByokOnlyOffering={isKiloByokOnlyOffering}
        onToggleProviderEnabled={handleToggleProviderEnabled}
        onToggleModelAllowed={handleToggleModelAllowed}
        onSetModelsAllowed={handleSetModelsAllowed}
        onClose={() => actions.setInfoProviderSlug(null)}
      />

      <ModelSelectionStatusBar
        isVisible={hasUnsavedChanges}
        isSaving={updateOrganizationSettings.isPending}
        selectedProvidersCount={enabledProviderSlugs.size}
        selectedModelsCount={allowedModelIds.size}
        onSave={handleSaveChanges}
        onCancel={handleCancelChanges}
      />
    </>
  );
}
