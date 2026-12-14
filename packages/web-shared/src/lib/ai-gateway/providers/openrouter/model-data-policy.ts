import type { OpenRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

/**
 * An OpenRouter provider's own training policy applies to every offering. For providers only
 * Vercel lists, the provider policy summarizes all models, so use it only as a fallback.
 */
export function withSnapshotDataPolicy(
  model: OpenRouterModel,
  providerPolicy: { training: boolean; retainsPrompts: boolean },
  trainingPolicySource: 'provider' | 'endpoints' = 'provider'
): OpenRouterModel {
  if (!model.endpoint) return model;
  const training =
    trainingPolicySource === 'endpoints'
      ? modelTrains(model, providerPolicy.training)
      : providerPolicy.training || model.endpoint.data_policy?.training === true;
  const retainsPrompts = modelRetainsPrompts(model, providerPolicy.retainsPrompts);

  return {
    ...model,
    endpoint: {
      ...model.endpoint,
      data_policy: {
        training,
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
