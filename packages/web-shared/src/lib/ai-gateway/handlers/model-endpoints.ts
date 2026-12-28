import type { NextRequest } from 'next/server';
import { getOpenRouterModelsMetadataFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { getOpenRouterAliasTarget } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import {
  getProviderDisplayPricing,
  getVercelModelForPricing,
  getVercelPricingMetadata,
  isVercelEndpointOfProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-endpoint-pricing';
import { getModelDisplayPricing } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/display-pricing';
import { isUnavailableModel } from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import type { Endpoint } from '@kilocode/db/schema-types';
import {
  catalogJsonResponse,
  catalogRevisionKey,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/catalog-cache-headers';

export async function handleModelEndpointsRequest(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string; model: string }> }
) {
  const { provider, model } = await params;
  const modelId = `${provider}/${model}`;
  if (await isUnavailableModel(modelId)) {
    return catalogJsonResponse(
      request,
      { error: { message: 'Not Found', code: 404 } },
      { cacheScope: 'shared', status: 404 }
    );
  }

  const [models, vercel] = await Promise.all([
    getOpenRouterModelsMetadataFromDatabase(),
    getVercelPricingMetadata(),
  ]);
  const storedModel = models[modelId];

  if (!storedModel) {
    return catalogJsonResponse(
      request,
      { error: { message: 'Not Found', code: 404 } },
      { cacheScope: 'shared', status: 404 }
    );
  }

  // A latest alias is served by its target, so it lists the target's endpoints and prices.
  const aliasTargetId = getOpenRouterAliasTarget(models, modelId);
  const servingModel = (aliasTargetId && models[aliasTargetId]) || storedModel;
  const vercelModel = await getVercelModelForPricing(vercel, servingModel.id);
  const { reasoning: _reasoning, ...modelMetadata } = storedModel;
  const openRouterEndpoints = servingModel.endpoints.map(endpoint => {
    const pricing = getProviderDisplayPricing(
      endpoint.tag,
      endpoint.pricing,
      vercelModel,
      'shortContext'
    );
    return pricing ? { ...endpoint, pricing } : endpoint;
  });
  const vercelOnlyEndpoints = getVercelOnlyProviderEndpoints(
    servingModel.endpoints,
    vercelModel?.endpoints ?? []
  );

  return catalogJsonResponse(
    request,
    {
      data: {
        ...modelMetadata,
        endpoints: [...openRouterEndpoints, ...vercelOnlyEndpoints],
      },
    },
    {
      cacheScope: 'shared',
      cacheRoute: `openrouter/models/${modelId}/endpoints`,
      revisionKey: catalogRevisionKey(
        'openrouter/models/endpoints',
        storedModel,
        servingModel,
        vercelModel
      ),
    }
  );
}

/**
 * The Vercel endpoints of providers that serve the model through Vercel AI Gateway only, tagged
 * with Vercel's provider id. Providers OpenRouter also lists are already priced from both gateways.
 */
function getVercelOnlyProviderEndpoints(
  openRouterEndpoints: readonly Endpoint[],
  vercelEndpoints: readonly Endpoint[]
): Endpoint[] {
  const openRouterProviders = openRouterEndpoints.flatMap(
    endpoint => endpoint.tag ?? endpoint.provider_name ?? []
  );
  return vercelEndpoints.flatMap(endpoint => {
    const provider = endpoint.provider_name ?? endpoint.tag;
    if (
      !provider ||
      openRouterProviders.some(openRouterProvider =>
        isVercelEndpointOfProvider(endpoint, openRouterProvider)
      )
    ) {
      return [];
    }
    const { pricing: vercelPricing, ...rest } = endpoint;
    const pricing = getModelDisplayPricing(vercelPricing);
    return [{ ...rest, tag: provider, provider_name: provider, ...(pricing && { pricing }) }];
  });
}
