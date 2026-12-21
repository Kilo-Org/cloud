import {
  compileByokOnlyRules,
  hasNonVirtualProvider,
  isExhaustedByByokOnlyRules,
} from '@kilocode/web-shared/lib/ai-gateway/kilo-routes-exhausted';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { getByokOnlyProvidersConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';

/**
 * Run after tagging the caller's keys and connections. Without a provider restriction, use the
 * catalog's providers. Missing or virtual-only metadata is not evidence that a model is unusable.
 */
export async function withoutUnservableByokOnlyModels(
  models: readonly OpenRouterCatalogModel[],
  organization?: {
    allowedProvidersByModel: ReadonlyMap<string, ReadonlySet<string>>;
    isNonTrialEnterprise: () => Promise<boolean>;
  },
  revisionParts?: unknown[]
): Promise<OpenRouterCatalogModel[]> {
  const providersFor = (model: OpenRouterCatalogModel) =>
    organization?.allowedProvidersByModel.get(model.id) ?? model.inference_provider_ids;

  let requiresEvaluation = false;
  for (const model of models) {
    if (model.hasUserByokAvailable) continue;
    if (hasNonVirtualProvider(providersFor(model))) {
      requiresEvaluation = true;
      break;
    }
  }
  if (!requiresEvaluation) return [...models];

  const config = await getByokOnlyProvidersConfig();
  revisionParts?.push(config);
  if (config.rules.length === 0) return [...models];

  const rules = compileByokOnlyRules(config);
  const isNonTrialEnterprise = organization?.isNonTrialEnterprise ?? (async () => false);
  let nonTrialEnterprise: Promise<boolean> | undefined;
  const visible: OpenRouterCatalogModel[] = [];
  for (const model of models) {
    if (model.hasUserByokAvailable) {
      visible.push(model);
      continue;
    }
    const providers = providersFor(model);
    if (!isExhaustedByByokOnlyRules(rules.all, model.id, providers)) {
      visible.push(model);
      continue;
    }
    // A custom LLM routes to its own upstream, which the rules do not cover.
    if (await isCustomLlm(model.id)) {
      visible.push(model);
      continue;
    }
    if (isExhaustedByByokOnlyRules(rules.nonTrialEnterprise, model.id, providers)) continue;
    if (await (nonTrialEnterprise ??= isNonTrialEnterprise())) visible.push(model);
  }
  return visible;
}
