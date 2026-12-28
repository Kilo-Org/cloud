import type { OpenRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

/**
 * Resolves the offering's own data policy. The provider policy only fills in what the offering
 * does not report. A provider cannot train on prompts it does not store, so an offering that
 * trains loses its ZDR guarantee.
 */
export function withSnapshotDataPolicy(
  model: OpenRouterModel,
  providerPolicy: { noTraining: boolean; zdr: boolean }
): OpenRouterModel {
  if (!model.endpoint) return model;
  const noTraining = modelHasNoTraining(model, providerPolicy.noTraining);
  const zdr = noTraining && modelHasZdr(model, providerPolicy.zdr);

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
