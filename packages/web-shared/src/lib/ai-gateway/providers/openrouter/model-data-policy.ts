import type { OpenRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

/**
 * A provider policy is only a fallback for Vercel-only providers (it summarizes all models)
 * and OpenRouter offerings restricted to non-training endpoints at dispatch.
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
