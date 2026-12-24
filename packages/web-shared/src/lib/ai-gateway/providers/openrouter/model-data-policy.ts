import type { OpenRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

/**
 * A provider policy is only a fallback for Vercel-only providers (it summarizes all models)
 * and OpenRouter offerings restricted to non-training endpoints at dispatch.
 */
export function withSnapshotDataPolicy(
  model: OpenRouterModel,
  providerPolicy: { noTraining: boolean; zdr: boolean },
  trainingPolicySource: 'provider' | 'endpoints' = 'provider'
): OpenRouterModel {
  if (!model.endpoint) return model;
  const noTraining =
    trainingPolicySource === 'endpoints'
      ? modelHasNoTraining(model, providerPolicy.noTraining)
      : providerPolicy.noTraining && model.endpoint.data_policy?.noTraining !== false;
  const zdr = modelHasZdr(model, providerPolicy.zdr);

  return {
    ...model,
    endpoint: {
      ...model.endpoint,
      data_policy: {
        noTraining,
        zdr,
        ...(zdr && model.endpoint.data_policy?.safetyRetention && { safetyRetention: true }),
      },
    },
  };
}

/** Whether the offering guarantees no training. A model without its own policy has the provider's. */
export function modelHasNoTraining(model: OpenRouterModel, providerNoTraining: boolean): boolean {
  return model.endpoint?.data_policy?.noTraining ?? providerNoTraining;
}

/** Whether the offering guarantees ZDR. A model without its own policy has the provider's. */
export function modelHasZdr(model: OpenRouterModel, providerZdr: boolean): boolean {
  return model.endpoint?.data_policy?.zdr ?? providerZdr;
}
