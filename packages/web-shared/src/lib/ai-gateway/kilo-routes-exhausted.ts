import type { ByokOnlyProvidersConfig } from '@kilocode/db/schema-types';
import { remainingOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import { resolveByokOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import { getByokOnlyProvidersConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import {
  findPartnerCustomLlm,
  isCustomLlm,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { withoutVirtualProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';

/**
 * Whether the providers a policy lets serve a model are all providers Kilo does not route that
 * model to on its own accounts (see `getByokOnlyProviders`), so only one of the caller's keys can
 * serve it. `isNonTrialEnterprise` is called only when the answer depends on it.
 */
export function kiloRoutesExhaustedFor(isNonTrialEnterprise: () => Promise<boolean>) {
  let config: Promise<ByokOnlyProvidersConfig> | undefined;
  return async (
    modelId: string,
    eligibleProviderRoutes: Iterable<string> | undefined
  ): Promise<boolean> => {
    if (!eligibleProviderRoutes) return false;
    const only = withoutVirtualProvider([...eligibleProviderRoutes]);
    if (only.length === 0) return false;
    const byokOnlyProvidersConfig = await (config ??= getByokOnlyProvidersConfig());
    const exhaustedBy = (nonTrialEnterprise: boolean) =>
      remainingOnlyProviders(
        only,
        resolveByokOnlyProviders(byokOnlyProvidersConfig, modelId, nonTrialEnterprise)
      )?.length === 0;
    if (!exhaustedBy(false)) return false;
    // A custom LLM routes to its own upstream, which the rules do not cover.
    if (await isCustomLlm(modelId)) return false;
    // A non-trial enterprise is subject to the fewest rules.
    if (exhaustedBy(true)) return true;
    return !(await isNonTrialEnterprise());
  };
}

/**
 * Run after tagging the caller's keys and connections. Without a provider restriction, use the
 * catalog's providers. Missing or virtual-only metadata is not evidence that a model is unusable.
 */
export async function withoutUnservableByokOnlyModels(
  models: readonly OpenRouterCatalogModel[],
  organization?: {
    allowedProvidersByModel: ReadonlyMap<string, ReadonlySet<string>>;
    isNonTrialEnterprise: () => Promise<boolean>;
    denyDataCollection: boolean;
  }
): Promise<OpenRouterCatalogModel[]> {
  const exhausted = kiloRoutesExhaustedFor(
    organization?.isNonTrialEnterprise ?? (async () => false)
  );
  const visible: OpenRouterCatalogModel[] = [];
  for (const model of models) {
    const allowed = organization?.allowedProvidersByModel.get(model.id);
    const providers = allowed ?? model.inference_provider_ids;
    if (model.hasUserByokAvailable || !(await exhausted(model.id, providers))) {
      visible.push(model);
      continue;
    }
    // A partner can serve a catalog id without appearing in its provider snapshot. A policy
    // allow-list, unlike the snapshot, already limits the partner to the routes checked above.
    if (allowed) continue;
    const partner = await findPartnerCustomLlm(model.alias_target ?? model.id);
    if (
      !partner ||
      (organization?.denyDataCollection && partner.definition.may_train_on_prompts !== false)
    )
      continue;
    if (!(await exhausted(model.id, [partner.definition.partner.inference_provider]))) {
      visible.push(model);
    }
  }
  return visible;
}
