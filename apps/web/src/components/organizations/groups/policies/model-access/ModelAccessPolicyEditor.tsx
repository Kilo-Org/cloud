'use client';

import type { OrganizationGroupModelAccessPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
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
import { headquartersOptions } from '@/components/organizations/providers-and-models/ProviderCountry';
import { compareModelRows } from '@/components/organizations/providers-and-models/modelOrder';
import {
  filterModelRows,
  filterProviderRows,
  NO_POLICY_FILTERS,
} from '@/components/organizations/providers-and-models/policyFilters';
import { usePreferredModels } from '@/components/shared/usePreferredModels';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { fromStoredProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/stored-catalog';
import { useTRPC } from '@/lib/trpc/utils';
import type { ModelAccessPolicyTarget } from './model-access.definition.client';
import {
  buildProviderGrantIndex,
  getProviderGrantsFromIndex,
  isVirtualProviderAlone,
} from './providerGrants';

const accessDescriptions = {
  default:
    'Members can use a model if the model or one of its providers is enabled here. This sets their default access, and group policies can add to it.',
  group:
    'Members of this group can use a model if the model or one of its providers is enabled here. This adds to any access they have from the default policy and their other groups.',
} satisfies Record<ModelAccessPolicyTarget, string>;

function countLabel(count: number, noun: string) {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

export function ModelAccessPolicyEditor({
  organizationId,
  target,
  policy,
  onSave,
  onCancel,
}: {
  organizationId: string;
  target: ModelAccessPolicyTarget;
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
  const providers = useMemo(
    () => editorData?.catalog.providers.map(fromStoredProvider) ?? [],
    [editorData]
  );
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
  const [headquarters, setHeadquarters] = useState<string[]>([]);

  const selectedModels = useMemo(() => new Set(modelIds.map(normalizeModelId)), [modelIds]);
  const selectedProviders = useMemo(
    () => new Set(providerSlugs.map(slug => normalizeInferenceProviderId(slug))),
    [providerSlugs]
  );
  const providerIndex = useMemo(() => buildModelProvidersIndex(providers), [providers]);

  const isKiloByokOnlyOffering = useMemo(
    () => (byokRules ? kiloByokOnlyOfferings(byokRules.rules) : NO_KILO_BYOK_ONLY_OFFERINGS),
    [byokRules]
  );
  const providerGrantIndex = useMemo(
    () => buildProviderGrantIndex(providers, isKiloByokOnlyOffering),
    [isKiloByokOnlyOffering, providers]
  );
  const providerGrants = useMemo(
    () => getProviderGrantsFromIndex(providerGrantIndex, selectedProviders),
    [providerGrantIndex, selectedProviders]
  );

  const preferredModels = usePreferredModels();
  const modelRows = useMemo((): ModelRow[] => {
    const preferredIndexByModelId = new Map(
      preferredModels.map((modelId, index) => [normalizeModelId(modelId), index])
    );
    const rows = models.map(model => {
      const modelId = normalizeModelId(model.slug);
      const routes = [...(providerIndex.get(modelId) ?? [])];
      return {
        modelId,
        modelName: model.name,
        providerSlugs: routes,
        preferredIndex: preferredIndexByModelId.get(modelId),
      };
    });
    return rows.sort(compareModelRows);
  }, [models, preferredModels, providerIndex]);

  const activeSelectedModels = selectedModelsOnly ? selectedModels : undefined;
  const activeProviderGrants = selectedModelsOnly ? providerGrants : undefined;

  const filteredModels = useMemo(
    () =>
      filterModelRows(modelRows, {
        search: modelSearch,
        selectedOnly: selectedModelsOnly,
        isSelected: row =>
          activeSelectedModels?.has(row.modelId) === true ||
          activeProviderGrants?.has(row.modelId) === true,
      }),
    [activeProviderGrants, activeSelectedModels, modelRows, modelSearch, selectedModelsOnly]
  );

  const providerRows = useMemo(
    () => buildProviderRows(providers, normalizeInferenceProviderId, isKiloByokOnlyOffering),
    [isKiloByokOnlyOffering, providers]
  );

  const endpointModelIdsByProviderSlug = useMemo(() => {
    const bySlug = new Map<string, string[]>();
    for (const provider of providers) {
      const slug = normalizeInferenceProviderId(provider.slug);
      if (bySlug.has(slug)) continue;
      const modelIds: string[] = [];
      for (const model of provider.models) {
        if (model.endpoint) modelIds.push(normalizeModelId(model.slug));
      }
      bySlug.set(slug, modelIds);
    }
    return bySlug;
  }, [providers]);

  // Saved selections can be missing from the catalog. The lists leave them out; `save` keeps them.
  const listedModels = useMemo(
    () => new Set(modelRows.map(row => row.modelId).filter(id => selectedModels.has(id))),
    [modelRows, selectedModels]
  );
  const listedProviders = useMemo(
    () =>
      new Set(
        providerRows.map(row => row.providerSlug).filter(slug => selectedProviders.has(slug))
      ),
    [providerRows, selectedProviders]
  );
  const unlistedModelCount = selectedModels.size - listedModels.size;
  const unlistedProviderCount = selectedProviders.size - listedProviders.size;

  const providerHeadquartersOptions = useMemo(
    () => headquartersOptions(providerRows),
    [providerRows]
  );

  const filteredProviders = useMemo(
    () =>
      filterProviderRows(providerRows, {
        search: providerSearch,
        filters: providerFilters,
        headquarters,
        selectedOnly: selectedProvidersOnly,
        isSelected: row => selectedProviders.has(row.providerSlug),
        hasByokRules: !!byokRules,
        showOpenRouterRequired: !!showOpenRouterRequired,
      }),
    [
      byokRules,
      headquarters,
      providerFilters,
      providerRows,
      providerSearch,
      selectedProviders,
      selectedProvidersOnly,
      showOpenRouterRequired,
    ]
  );

  const selectedModelCountByProvider = useMemo(() => {
    const counts = new Map<string, number>();
    providerRows.forEach(provider => {
      const modelIds = endpointModelIdsByProviderSlug.get(provider.providerSlug) ?? [];
      const providerSelected = selectedProviders.has(provider.providerSlug);
      let count = 0;
      for (const modelId of modelIds) {
        if (selectedModels.has(modelId) || (providerSelected && providerGrants.has(modelId))) {
          count += 1;
        }
      }
      counts.set(provider.providerSlug, count);
    });
    return counts;
  }, [
    endpointModelIdsByProviderSlug,
    providerGrants,
    providerRows,
    selectedModels,
    selectedProviders,
  ]);

  const onToggleModelAllowed = useCallback((modelId: string, selected: boolean) => {
    setModelIds(current =>
      selected
        ? sortUniqueStrings([...current, modelId])
        : current.filter(value => normalizeModelId(value) !== modelId)
    );
  }, []);

  const onSetModelsAllowed = useCallback((modelIds: string[], enabled: boolean) => {
    const affectedIds = new Set(modelIds);
    setModelIds(current =>
      enabled
        ? sortUniqueStrings([...current, ...affectedIds])
        : current.filter(value => !affectedIds.has(normalizeModelId(value)))
    );
  }, []);

  const onOpenModelDetails = useCallback(() => undefined, []);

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
  if (editorDataQuery.isError || models.length === 0) {
    return (
      <div role="alert" className="type-body flex flex-wrap items-center gap-3 p-5">
        <p className="text-status-destructive">
          {editorDataQuery.error?.message ?? 'Unable to load the model catalog.'}
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={editorDataQuery.isFetching}
          onClick={() => void editorDataQuery.refetch()}
        >
          Retry
        </Button>
      </div>
    );
  }

  return (
    <div className="flex min-h-full flex-col">
      <div className="grid flex-1 content-start gap-4 p-5">
        <p className="type-body text-muted-foreground">{accessDescriptions[target]}</p>
        {(unlistedModelCount > 0 || unlistedProviderCount > 0) && (
          <p className="type-label text-muted-foreground">
            Not in the current catalog, but kept in this policy:{' '}
            {[
              unlistedModelCount > 0 && countLabel(unlistedModelCount, 'model'),
              unlistedProviderCount > 0 && countLabel(unlistedProviderCount, 'provider'),
            ]
              .filter(Boolean)
              .join(' and ')}
            .
          </p>
        )}
        <p className="type-label text-muted-foreground">
          Direct BYOK models with a provider prefix remain available organization-wide. Keys that
          use Kilo catalog model IDs follow this policy.
        </p>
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
              allowedModelIds={listedModels}
              providerGrantsByModelId={providerGrants}
              enabledProviderSlugs={listedProviders}
              filteredModelRows={filteredModels}
              onToggleModelAllowed={onToggleModelAllowed}
              onSetModelsAllowed={onSetModelsAllowed}
              onOpenModelDetails={onOpenModelDetails}
            />
          </TabsContent>
          <TabsContent value="providers" className="mt-4">
            {isVirtualProviderAlone(selectedProviders) && (
              <p role="status" className="type-body text-status-warning mb-2">
                Virtual offers only routers. Enable another provider to grant them.
              </p>
            )}
            <ProvidersTab
              showOpenRouterRequired={showOpenRouterRequired}
              scope="group"
              showDetails={false}
              isLoading={false}
              canEdit
              search={providerSearch}
              enabledOnly={selectedProvidersOnly}
              filters={providerFilters}
              providerHeadquartersFilter={headquarters}
              providerHeadquartersOptions={providerHeadquartersOptions}
              filteredProviderRows={filteredProviders}
              enabledProviderSlugs={listedProviders}
              enabledModelCountByProviderSlug={selectedModelCountByProvider}
              onSearchChange={setProviderSearch}
              onEnabledOnlyChange={setSelectedProvidersOnly}
              onFiltersChange={setProviderFilters}
              onProviderHeadquartersFilterChange={setHeadquarters}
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
