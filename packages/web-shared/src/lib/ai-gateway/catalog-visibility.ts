import { kiloRoutesExhaustedFor } from '@kilocode/web-shared/lib/ai-gateway/kilo-routes-exhausted';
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
  const requiresByok = kiloRoutesExhaustedFor(
    organization?.isNonTrialEnterprise ?? (async () => false),
    config => revisionParts?.push(config)
  );
  const visible: OpenRouterCatalogModel[] = [];
  for (const model of models) {
    const providers =
      organization?.allowedProvidersByModel.get(model.id) ?? model.inference_provider_ids;
    if (model.hasUserByokAvailable || !(await requiresByok(model.id, providers))) {
      visible.push(model);
    }
  }
  return visible;
}
