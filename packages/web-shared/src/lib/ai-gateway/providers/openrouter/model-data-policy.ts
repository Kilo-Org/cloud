import type { OpenRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

/**
 * ZDR always comes with no training: a provider cannot train on prompts it does not store. So an
 * offering's own ZDR and no-training guarantees outrank a provider default that allows training,
 * and an offering that trains loses its ZDR guarantee.
 *
 * A provider policy is only a fallback for Vercel-only providers (it summarizes all models)
 * and OpenRouter offerings restricted to non-training endpoints at dispatch.
 */
export function withSnapshotDataPolicy(
  model: OpenRouterModel,
  providerPolicy: { noTraining: boolean; zdr: boolean },
  trainingPolicySource: 'provider' | 'endpoints' = 'provider'
): OpenRouterModel {
  if (!model.endpoint) return model;
  const offeringNoTraining = model.endpoint.data_policy?.noTraining;
  const reportsZdr = modelHasZdr(model, providerPolicy.zdr);
  const noTraining =
    trainingPolicySource === 'endpoints'
      ? modelHasNoTraining(model, providerPolicy.noTraining)
      : providerPolicy.noTraining
        ? offeringNoTraining !== false
        : reportsZdr && offeringNoTraining === true;
  const zdr = reportsZdr && noTraining;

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
