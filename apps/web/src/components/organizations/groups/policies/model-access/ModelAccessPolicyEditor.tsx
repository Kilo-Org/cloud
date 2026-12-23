'use client';

import type { OrganizationGroupModelAccessPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { ModelsTab } from '@/components/organizations/providers-and-models/ModelsTab';
import { ProvidersTab } from '@/components/organizations/providers-and-models/ProvidersTab';
import { buildProviderRows } from '@/components/organizations/providers-and-models/providerRows';
import {
  buildModelProvidersIndex,
  sortUniqueStrings,
} from '@/components/organizations/providers-and-models/allowLists.domain';
import {
  kiloByokOnlyOfferings,
  NO_KILO_BYOK_ONLY_OFFERINGS,
} from '@/components/organizations/providers-and-models/kilo-byok-only-offerings';
import type { ModelRow } from '@/components/organizations/providers-and-models/providersAndModels.types';
import {
  providerLocations,
  sortedCountries,
} from '@/components/organizations/providers-and-models/ProviderCountry';
import { compareModelRows } from '@/components/organizations/providers-and-models/modelOrder';
import {
  matchesPolicyFilters,
  NO_POLICY_FILTERS,
} from '@/components/organizations/providers-and-models/policyFilters';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { useTRPC } from '@/lib/trpc/utils';

export function ModelAccessPolicyEditor({
  organizationId,
  policy,
  onSave,
  onCancel,
}: {
  organizationId: string;
  policy: OrganizationGroupModelAccessPolicy;
  onSave: (policy: OrganizationGroupModelAccessPolicy) => void;
  onCancel: () => void;
}) {
  const trpc = useTRPC();
  const editorDataQuery = useQuery(
    trpc.organizations.groups.getPolicyEditorData.queryOptions({
      organizationId,
      policyType: 'model_access',
    })
  );
  const { data: gateway } = useQuery(
    trpc.organizations.settings.getGatewaySettings.queryOptions({ organizationId })
  );
  const { data: byokRules } = useQuery(
    trpc.organizations.settings.getKiloByokOnlyProviderRules.queryOptions({ organizationId })
  );
  const showOpenRouterRequired = gateway?.available === true;
  const editorData =
    editorDataQuery.data?.policyType === 'model_access' ? editorDataQuery.data : undefined;
  const providers = useMemo(() => editorData?.catalog.providers ?? [], [editorData]);
  const models = useMemo(() => {
    const modelsBySlug = new Map<string, (typeof providers)[number]['models'][number]>();
    providers.forEach(provider =>
      provider.models.forEach(model => {
        if (model.endpoint && !modelsBySlug.has(model.slug)) modelsBySlug.set(model.slug, model);
      })
    );
    return [...modelsBySlug.values()];
  }, [providers]);
  const [modelIds, setModelIds] = useState<string[]>(
    policy.data.mode === 'selected' ? policy.data.model_allow_list : []
  );
  const [providerSlugs, setProviderSlugs] = useState<string[]>(
    policy.data.mode === 'selected' ? policy.data.provider_allow_list : []
  );
  const [modelSearch, setModelSearch] = useState('');
  const [selectedModelsOnly, setSelectedModelsOnly] = useState(false);
  const [providerSearch, setProviderSearch] = useState('');
  const [selectedProvidersOnly, setSelectedProvidersOnly] = useState(false);
  const [providerFilters, setProviderFilters] = useState(NO_POLICY_FILTERS);
  const [locations, setLocations] = useState<string[]>([]);

  const selectedModels = useMemo(() => new Set(modelIds.map(normalizeModelId)), [modelIds]);
  const selectedProviders = useMemo(
    () => new Set(providerSlugs.map(slug => normalizeInferenceProviderId(slug))),
    [providerSlugs]
  );
  const providerIndex = useMemo(() => buildModelProvidersIndex(providers), [providers]);

  const modelRows = useMemo((): ModelRow[] => {
    const rows = models.map(model => {
      const modelId = normalizeModelId(model.slug);
      const routes = [...(providerIndex.get(modelId) ?? [])];
      return {
        modelId,
        modelName: model.name,
        providerSlugs: routes,
        preferredIndex: undefined,
      };
    });
    return rows.sort(compareModelRows);
  }, [models, providerIndex]);

  const filteredModels = useMemo(() => {
    const search = modelSearch.trim().toLowerCase();
    return modelRows.filter(row => {
      if (selectedModelsOnly && !selectedModels.has(row.modelId)) return false;
      return (
        !search ||
        row.modelName.toLowerCase().includes(search) ||
        row.modelId.toLowerCase().includes(search) ||
        row.providerSlugs.some(slug => slug.toLowerCase().includes(search))
      );
    });
  }, [modelRows, modelSearch, selectedModels, selectedModelsOnly]);

  const providerRows = useMemo(
    () =>
      buildProviderRows(
        providers,
        normalizeInferenceProviderId,
        byokRules ? kiloByokOnlyOfferings(byokRules.rules) : NO_KILO_BYOK_ONLY_OFFERINGS
      ),
    [byokRules, providers]
  );

  const locationOptions = useMemo(
    () => sortedCountries(providerRows.flatMap(providerLocations)),
    [providerRows]
  );

  const filteredProviders = useMemo(() => {
    const search = providerSearch.trim().toLowerCase();
    return providerRows.filter(row => {
      if (selectedProvidersOnly && !selectedProviders.has(row.providerSlug)) return false;
      if (
        !matchesPolicyFilters(
          {
            trains: row.trains,
            retainsPrompts: row.retainsPrompts,
            requirements: byokRules && {
              openRouterRequired: showOpenRouterRequired && row.openRouterRequired === true,
              byokRequired: row.byokOnly === true || row.allModelsByokOnly === true,
              hasUnrestrictedRoute: row.hasUnrestrictedRoute === true,
            },
          },
          providerFilters
        )
      )
        return false;
      if (locations.length > 0 && !providerLocations(row).some(code => locations.includes(code)))
        return false;
      return (
        !search ||
        row.providerDisplayName.toLowerCase().includes(search) ||
        row.providerSlug.toLowerCase().includes(search)
      );
    });
  }, [
    byokRules,
    locations,
    providerFilters,
    providerRows,
    providerSearch,
    selectedProviders,
    selectedProvidersOnly,
    showOpenRouterRequired,
  ]);

  const selectedModelCountByProvider = useMemo(() => {
    const counts = new Map<string, number>();
    providerRows.forEach(provider => {
      const models =
        providers.find(item => normalizeInferenceProviderId(item.slug) === provider.providerSlug)
          ?.models ?? [];
      counts.set(
        provider.providerSlug,
        // Granting a provider grants every model it offers.
        selectedProviders.has(provider.providerSlug)
          ? provider.modelCount
          : models.filter(
              model => model.endpoint && selectedModels.has(normalizeModelId(model.slug))
            ).length
      );
    });
    return counts;
  }, [providerRows, providers, selectedModels, selectedProviders]);

  function save() {
    onSave({
      type: 'model_access',
      data: {
        mode: 'selected',
        model_allow_list: sortUniqueStrings([...selectedModels]),
        provider_allow_list: sortUniqueStrings([...selectedProviders]),
      },
    });
  }

  if (editorDataQuery.isLoading) {
    return <p className="type-body text-muted-foreground p-5">Loading model catalog...</p>;
  }
  if (editorDataQuery.isError || !editorData) {
    return (
      <p role="alert" className="type-body text-status-destructive p-5">
        {editorDataQuery.error?.message ?? 'Unable to load the model catalog.'}
      </p>
    );
  }

  return (
    <div className="flex min-h-full flex-col">
      <div className="grid flex-1 content-start gap-4 p-5">
        <Tabs defaultValue="models">
          <TabsList>
            <TabsTrigger value="models">Models</TabsTrigger>
            <TabsTrigger value="providers">Providers</TabsTrigger>
          </TabsList>
          <TabsContent value="models" className="mt-4">
            <ModelsTab
              scope="group"
              newModelsDisabledByDefault={false}
              showDetails={false}
              isLoading={false}
              canEdit
              search={modelSearch}
              enabledOnly={selectedModelsOnly}
              onSearchChange={setModelSearch}
              onEnabledOnlyChange={setSelectedModelsOnly}
              allowedModelIds={selectedModels}
              enabledProviderSlugs={selectedProviders}
              filteredModelRows={filteredModels}
              onToggleModelAllowed={(modelId, selected) =>
                setModelIds(current =>
                  selected
                    ? sortUniqueStrings([...current, modelId])
                    : current.filter(value => normalizeModelId(value) !== modelId)
                )
              }
              onSetModelsAllowed={(modelIds, enabled) => {
                const affectedIds = new Set(modelIds);
                setModelIds(current =>
                  enabled
                    ? sortUniqueStrings([...current, ...affectedIds])
                    : current.filter(value => !affectedIds.has(normalizeModelId(value)))
                );
              }}
              onOpenModelDetails={() => undefined}
            />
          </TabsContent>
          <TabsContent value="providers" className="mt-4">
            <ProvidersTab
              showOpenRouterRequired={showOpenRouterRequired}
              scope="group"
              showDetails={false}
              isLoading={false}
              canEdit
              search={providerSearch}
              enabledOnly={selectedProvidersOnly}
              filters={providerFilters}
              providerLocationsFilter={locations}
              providerLocationOptions={locationOptions}
              filteredProviderRows={filteredProviders}
              enabledProviderSlugs={selectedProviders}
              enabledModelCountByProviderSlug={selectedModelCountByProvider}
              onSearchChange={setProviderSearch}
              onEnabledOnlyChange={setSelectedProvidersOnly}
              onFiltersChange={setProviderFilters}
              onProviderLocationsFilterChange={setLocations}
              onToggleProviderEnabled={(providerSlug, selected) =>
                setProviderSlugs(current =>
                  selected
                    ? sortUniqueStrings([...current, providerSlug])
                    : current.filter(value => normalizeInferenceProviderId(value) !== providerSlug)
                )
              }
              onSetProvidersEnabled={(providerSlugs, enabled) => {
                const affectedSlugs = new Set(providerSlugs);
                setProviderSlugs(current =>
                  enabled
                    ? sortUniqueStrings([...current, ...affectedSlugs])
                    : current.filter(
                        value => !affectedSlugs.has(normalizeInferenceProviderId(value))
                      )
                );
              }}
              onOpenProviderDetails={() => undefined}
            />
          </TabsContent>
        </Tabs>
        <p className="type-label text-muted-foreground">
          Direct BYOK models with a provider prefix remain available organization-wide. Keys that
          use Kilo catalog model IDs follow this policy.
        </p>
      </div>
      <div className="sticky bottom-0 flex items-center justify-end gap-2 border-t bg-surface-raised px-5 py-3">
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button onClick={save}>Apply</Button>
      </div>
    </div>
  );
}
