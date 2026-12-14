'use client';

import { useMemo, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { LoadingCard } from '@/components/LoadingCard';
import { ErrorCard } from '@/components/ErrorCard';
import { Settings } from 'lucide-react';
import { CardLinkFooter } from '@/components/ui/card.client';
import { ChevronRight } from 'lucide-react';
import { CondensedProviderAndModelsList } from '@/components/models/CondensedProviderAndModelsList';
import { DefaultModelDialog } from './providers-and-models/DefaultModelDialog';
import { AvailableModelsDialog } from './providers-and-models/AvailableModelsDialog';
import { useOpenRouterModelsAndProviders } from '@/lib/hooks/use-openrouter-models';
import {
  useOrganizationAvailableModels,
  useOrganizationWithMembers,
} from '@/app/api/organizations/hooks';
import type { ProviderSelection } from '@/components/models/util';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';

type OrganizationProvidersAndModelsConfigurationCardProps = {
  organizationId: string;
  readonly: boolean;
};

type ProviderForSummaryCard = {
  slug: string;
  models: Array<{
    slug: string;
    endpoint?: unknown | null;
  }>;
};

/**
 * Group the member's eligible routes by provider. The snapshot lists all
 * endpoints, including providers that a group policy may exclude for one model
 * but allow for another.
 */
export function computeProviderSelectionsForSummaryCard(params: {
  openRouterProviders: ProviderForSummaryCard[];
  availableModels: ReadonlyArray<Pick<OpenRouterCatalogModel, 'id' | 'inference_provider_ids'>>;
}): ProviderSelection[] {
  const modelsByProvider = new Map<string, Set<string>>();
  for (const model of params.availableModels) {
    for (const id of model.inference_provider_ids ?? []) {
      const slug = normalizeInferenceProviderId(id);
      const models = modelsByProvider.get(slug) ?? new Set<string>();
      models.add(normalizeModelId(model.id));
      modelsByProvider.set(slug, models);
    }
  }

  const selections: ProviderSelection[] = [];

  for (const provider of params.openRouterProviders) {
    const providerSlug = normalizeInferenceProviderId(provider.slug);
    const eligibleModels = modelsByProvider.get(providerSlug);
    if (!eligibleModels) continue;

    const availableModels = provider.models
      .filter(model => model.endpoint && eligibleModels.has(normalizeModelId(model.slug)))
      .map(model => model.slug);

    if (availableModels.length > 0) {
      selections.push({
        slug: providerSlug,
        models: availableModels,
      });
    }
  }

  return selections;
}

export function OrganizationProvidersAndModelsConfigurationCard({
  organizationId,
  readonly,
}: OrganizationProvidersAndModelsConfigurationCardProps) {
  const [isDefaultModelDialogOpen, setIsDefaultModelDialogOpen] = useState(false);
  const [isAvailableModelsDialogOpen, setIsAvailableModelsDialogOpen] = useState(false);
  const organization = useOrganizationWithMembers(organizationId);
  const organizationData = organization.data;
  const {
    providers: openRouterProviders,
    isLoading,
    error: providerError,
  } = useOpenRouterModelsAndProviders();
  const availableModels = useOrganizationAvailableModels(organizationId);
  const providerSelections = useMemo(() => {
    if (!availableModels.data) return [];
    return computeProviderSelectionsForSummaryCard({
      openRouterProviders,
      availableModels: availableModels.data.data,
    });
  }, [openRouterProviders, availableModels.data]);

  if (organization.isLoading || isLoading) {
    return <LoadingCard title="" description="Loading providers and models..." rowCount={3} />;
  }

  if (!organizationData) {
    return (
      <ErrorCard
        title="Providers and models"
        description="Error loading organization data"
        error={organization.error}
        onRetry={() => void organization.refetch()}
      />
    );
  }

  const providerCount = providerSelections.length;
  const modelCount = availableModels.data?.data.length;

  return (
    <Card className="flex flex-col">
      <CardHeader className="mb-2">
        <CardTitle>
          <Settings className="mr-2 inline h-5 w-5" />
          Providers and models
        </CardTitle>
      </CardHeader>
      <CardDescription className="mb-6 px-6">
        {modelCount === undefined ? (
          availableModels.isError ? (
            'Could not load available models'
          ) : (
            'Loading available models…'
          )
        ) : (
          <>
            {providerError
              ? 'Could not load providers. '
              : `${providerCount} ${providerCount === 1 ? 'provider' : 'providers'} and `}
            <button
              onClick={() => setIsAvailableModelsDialogOpen(true)}
              className="cursor-pointer text-primary underline hover:text-primary-hover"
            >
              {modelCount} {modelCount === 1 ? 'model' : 'models'}
            </button>{' '}
            available to you
          </>
        )}
      </CardDescription>
      <CardContent className="flex-1 overflow-hidden">
        <div className="max-h-72 overflow-y-auto">
          <CondensedProviderAndModelsList
            selections={providerSelections}
            defaultModel={organizationData.settings?.default_model}
            onDefaultModelClick={() => {
              setIsDefaultModelDialogOpen(true);
            }}
            readonly={readonly}
          />
        </div>
        <CardLinkFooter
          href={`/organizations/${organizationId}/providers-and-models`}
          className="flex items-center gap-2"
        >
          {readonly ? 'View ' : 'Configure '} providers and models
          <span className="ml-auto">
            <ChevronRight className="h-4 w-4" />
          </span>
        </CardLinkFooter>
      </CardContent>

      <DefaultModelDialog
        open={isDefaultModelDialogOpen}
        onOpenChange={setIsDefaultModelDialogOpen}
        organizationId={organizationId}
        organizationSettings={organizationData?.settings}
        currentDefaultModel={organizationData?.settings?.default_model}
        organizationPlan={organizationData?.plan}
      />

      <AvailableModelsDialog
        open={isAvailableModelsDialogOpen}
        onOpenChange={setIsAvailableModelsDialogOpen}
        organizationId={organizationId}
      />
    </Card>
  );
}
