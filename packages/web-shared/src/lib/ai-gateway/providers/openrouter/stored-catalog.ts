import {
  fromCatalogModelDataPolicy,
  fromCatalogProviderDataPolicy,
  toCatalogModelDataPolicy,
  toCatalogProviderDataPolicy,
  type NormalizedOpenRouterResponse,
  type NormalizedProvider,
  type OpenRouterProvider,
  type StoredCatalogProvider,
  type StoredModelsByProvider,
} from '@kilocode/db/schema-types';

/**
 * Conversions between the stored `models_by_provider` snapshot, which the public catalog also
 * serves, and the types the code uses. Only the names of the data policy flags differ.
 */
export function fromStoredProvider(provider: StoredCatalogProvider): NormalizedProvider {
  return {
    ...provider,
    dataPolicy: fromCatalogProviderDataPolicy(provider.dataPolicy),
    models: provider.models.map(model => ({
      ...model,
      endpoint: model.endpoint && {
        ...model.endpoint,
        data_policy:
          model.endpoint.data_policy && fromCatalogModelDataPolicy(model.endpoint.data_policy),
      },
    })),
  };
}

export function fromStoredModelsByProvider(
  snapshot: StoredModelsByProvider
): NormalizedOpenRouterResponse {
  return { ...snapshot, providers: snapshot.providers.map(fromStoredProvider) };
}

export function toStoredModelsByProvider(
  snapshot: NormalizedOpenRouterResponse
): StoredModelsByProvider {
  return {
    ...snapshot,
    providers: snapshot.providers.map(provider => ({
      ...provider,
      dataPolicy: toCatalogProviderDataPolicy(provider.dataPolicy),
      models: provider.models.map(model => ({
        ...model,
        endpoint: model.endpoint && {
          ...model.endpoint,
          data_policy:
            model.endpoint.data_policy && toCatalogModelDataPolicy(model.endpoint.data_policy),
        },
      })),
    })),
  };
}

/** A provider entry as the public `/api/v1/providers` endpoint lists it. */
export function toPublicProvider(provider: OpenRouterProvider) {
  return { ...provider, dataPolicy: toCatalogProviderDataPolicy(provider.dataPolicy) };
}
