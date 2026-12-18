'use client';

import { useCallback, useEffect, useMemo } from 'react';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  useOrganizationWithMembers,
  useUpdateOrganizationSettings,
} from '@/app/api/organizations/hooks';
import { useOpenRouterModelsAndProviders } from '@/lib/hooks/use-openrouter-models';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { useRoleTesting } from '@/contexts/RoleTestingContext';
import { OrganizationContextProvider } from '../OrganizationContext';
import { OrganizationPageHeader } from '../OrganizationPageHeader';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { formatPrice, getCountryDisplayName } from '@/components/models/util';
import { ModelSelectionStatusBar } from '@/components/models/ModelSelectionStatusBar';
import { toast } from 'sonner';
import { ModelsTab } from '@/components/organizations/providers-and-models/ModelsTab';
import { ProvidersTab } from '@/components/organizations/providers-and-models/ProvidersTab';
import { ModelDetailsDialog } from '@/components/organizations/providers-and-models/ModelDetailsDialog';
import { ProviderDetailsDialog } from '@/components/organizations/providers-and-models/ProviderDetailsDialog';
import type {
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
import {
  modelRetainsPrompts,
  modelTrains,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/model-data-policy';
import { getOfferingPricing } from '@/components/organizations/providers-and-models/offeringPricing';
import { normalizeProviderIconUrl } from '@/components/organizations/providers-and-models/providerIconUrl';
import {
  KILO_BYOK_ONLY_OFFERING_DESCRIPTION,
  kiloByokOnlyOfferings,
  NO_KILO_BYOK_ONLY_OFFERINGS,
} from '@/components/organizations/providers-and-models/kilo-byok-only-offerings';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { AdvancedPoliciesTab } from '@/components/organizations/providers-and-models/AdvancedPoliciesTab';

type Props = {
  organizationId: string;
  role: OrganizationRole;
};

function EnterpriseOnlyMessage() {
  return (
    <div className="flex justify-center">
      <div className="bg-muted max-w-md rounded-lg border p-8 text-center shadow-sm">
        <h3 className="text-foreground mb-2 text-lg font-medium">Enterprise Feature</h3>
        <p className="text-muted-foreground text-sm">This is an enterprise only feature.</p>
      </div>
    </div>
  );
}

// NOTE: pricing formatting is shared with the model selector UI.

function formatPriceCompact(raw: string): string {
  return formatPrice(raw).replace('/1M tokens', '/1M');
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

export function OrganizationProvidersAndModelsPage({ organizationId, role }: Props) {
  const { assumedRole } = useRoleTesting();
  const isKiloAdmin = assumedRole === 'KILO ADMIN';
  const currentRole = (isKiloAdmin ? 'owner' : assumedRole) ?? role;
  const canEdit = isKiloAdmin || canManageOrganization(currentRole);
  // Auto routing card: owners, admins, billing managers, and platform admins may edit.
  // Do not widen page-level canEdit (provider allow-list stays owner/admin only).
  const canEditAutoRouting =
    isKiloAdmin || canManageOrganization(currentRole) || currentRole === 'billing_manager';

  const updateOrganizationSettings = useUpdateOrganizationSettings();
  const canEditLists = canEdit && !updateOrganizationSettings.isPending;

  const { data: organizationData } = useOrganizationWithMembers(organizationId);
  const trpc = useTRPC();
  const isEnterprise = organizationData?.plan === 'enterprise';
  const { data: settings } = useQuery(
    trpc.organizations.settings.getGatewaySettings.queryOptions(
      { organizationId },
      { enabled: isEnterprise }
    )
  );
  const gatewaySettings = settings?.available ? settings : undefined;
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
    if (!organizationData || !selectors.allModelIds.length) return;
    loadAllowLists(
      {
        ...organizationData.settings,
        disable_new_models:
          gatewaySettings?.disable_new_models ?? organizationData.settings?.disable_new_models,
      },
      'REFRESH_FROM_SERVER'
    );
  }, [
    gatewaySettings?.disable_new_models,
    loadAllowLists,
    organizationData,
    selectors.allModelIds.length,
  ]);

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
        providerIconUrl: normalizeProviderIconUrl(provider.icon?.url),
        trains: modelTrains(model, provider.dataPolicy.training),
        retainsPrompts: modelRetainsPrompts(model, provider.dataPolicy.retainsPrompts),
        safetyRetention: model.endpoint.data_policy?.safetyRetention === true,
        byokOnly: provider.byokOnly || kiloByokOnly,
        openRouterRequired: model.endpoint.openrouter_required === true,
        ...(kiloByokOnly && { byokOnlyDescription: KILO_BYOK_ONLY_OFFERING_DESCRIPTION }),
        inferenceRegions: model.endpoint.vercel_inference_regions ?? [],
        ...getOfferingPricing(model.endpoint.pricing),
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

  const byokOnlyProviderSlugs = useMemo(
    () =>
      new Set(
        openRouterProviders
          .filter(provider => provider.byokOnly)
          .map(provider => normalizeInferenceProviderId(provider.slug))
      ),
    [openRouterProviders]
  );

  const providerRows = useMemo((): ProviderRow[] => {
    const rows: ProviderRow[] = [];
    for (const provider of openRouterProviders) {
      const providerModels = provider.models.filter(m => m.endpoint);
      if (providerModels.length === 0) {
        continue;
      }

      rows.push({
        providerSlug: normalizeInferenceProviderId(provider.slug),
        providerDisplayName: provider.displayName,
        providerIconUrl: normalizeProviderIconUrl(provider.icon?.url),
        modelCount: providerModels.length,
        trains: provider.dataPolicy.training,
        retainsPrompts: provider.dataPolicy.retainsPrompts,
        headquarters: provider.headquarters,
        datacenters: provider.datacenters,
        byokOnly: provider.byokOnly,
      });
    }

    rows.sort((a, b) => a.providerDisplayName.localeCompare(b.providerDisplayName));
    return rows;
  }, [openRouterProviders]);

  const providerLocationOptions = useMemo((): string[] => {
    const locations = new Set<string>();
    for (const provider of providerRows) {
      if (provider.headquarters) {
        locations.add(getCountryDisplayName(provider.headquarters));
      }
      for (const dc of provider.datacenters ?? []) {
        locations.add(getCountryDisplayName(dc));
      }
    }

    return [...locations].sort((a, b) => a.localeCompare(b));
  }, [providerRows]);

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
        const matchesLocation =
          (row.headquarters &&
            state.providerLocationsFilter.includes(getCountryDisplayName(row.headquarters))) ||
          row.datacenters?.some(dc =>
            state.providerLocationsFilter.includes(getCountryDisplayName(dc))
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
        ...getOfferingPricing(model.endpoint.pricing),
        trains: modelTrains(model, provider.dataPolicy.training),
        retainsPrompts: modelRetainsPrompts(model, provider.dataPolicy.retainsPrompts),
        safetyRetention: model.endpoint.data_policy?.safetyRetention === true,
      });
    }

    rows.sort(compareRecommendedThenSourceIndex);

    return rows;
  }, [infoProvider, openRouterProviders, preferredIndexByModelId]);

  // NOTE: returns must happen after all hooks above, otherwise React will error
  // with "Rendered more hooks than during the previous render" as data loads.
  if (!organizationData) {
    return null;
  }

  if (!isEnterprise) {
    return (
      <OrganizationContextProvider value={{ userRole: currentRole, isKiloAdmin }}>
        <div className="flex w-full flex-col gap-y-8">
          <OrganizationPageHeader
            organizationId={organizationId}
            title="Providers & Models"
            showBackButton={false}
          />
          <EnterpriseOnlyMessage />
        </div>
      </OrganizationContextProvider>
    );
  }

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
    <OrganizationContextProvider value={{ userRole: currentRole, isKiloAdmin }}>
      <div className="flex w-full flex-col gap-y-8">
        <OrganizationPageHeader
          organizationId={organizationId}
          title="Providers & Models"
          showBackButton={false}
        />

        <Tabs defaultValue="models">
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
            forceMount
            className="mt-6 space-y-6 data-[state=inactive]:hidden"
          >
            <AutoRoutingModeCard organizationId={organizationId} readonly={!canEditAutoRouting} />
            <CustomRoutersCard organizationId={organizationId} readonly={!canEditAutoRouting} />
          </TabsContent>

          {gatewaySettings && (
            <TabsContent value="advanced-policies" className="mt-6">
              <AdvancedPoliciesTab
                organizationId={organizationId}
                canEdit={canEdit}
                settings={gatewaySettings}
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
                  context_length: infoBaseModel.context_length,
                  author: infoBaseModel.author,
                  input_modalities: infoBaseModel.input_modalities,
                  output_modalities: infoBaseModel.output_modalities,
                }
              : null
          }
          offerings={infoOfferings}
          allowedModelIds={allowedModelIds}
          enabledProviderSlugs={enabledProviderSlugs}
          formatPriceCompact={formatPriceCompact}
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
          formatPriceCompact={formatPriceCompact}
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
      </div>
    </OrganizationContextProvider>
  );
}
