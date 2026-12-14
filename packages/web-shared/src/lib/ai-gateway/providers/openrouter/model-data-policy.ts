import type { OpenRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

/**
 * Sync has already merged retention across the offering's routes. Training still takes the
 * provider-wide worst case because it also governs eligibility for data collection denial.
 */
export function withSnapshotDataPolicy(
  model: OpenRouterModel,
  providerPolicy: { training: boolean; retainsPrompts: boolean }
): OpenRouterModel {
  if (!model.endpoint) return model;
  const retainsPrompts = modelRetainsPrompts(model, providerPolicy.retainsPrompts);

  return {
    ...model,
    endpoint: {
      ...model.endpoint,
      data_policy: {
        training: providerPolicy.training || model.endpoint.data_policy?.training === true,
        retainsPrompts,
        ...(!retainsPrompts &&
          model.endpoint.data_policy?.safetyRetention && { safetyRetention: true }),
      },
    },
  };
}

export function modelTrains(model: OpenRouterModel, providerTrains: boolean): boolean {
  return model.endpoint?.data_policy?.training ?? providerTrains;
}

export function modelRetainsPrompts(
  model: OpenRouterModel,
  providerRetainsPrompts: boolean
): boolean {
  return model.endpoint?.data_policy?.retainsPrompts ?? providerRetainsPrompts;
}
