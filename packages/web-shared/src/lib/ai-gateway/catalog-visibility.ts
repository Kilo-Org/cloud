import { findPartnerCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { providerSettingsAllowPartner } from './custom-llm/partner-provider-settings';
import { getCustomLlmApiKinds } from './custom-llm/api-kinds';
import type { GatewayChatApiKind } from './providers/types';
import type { OpenRouterProviderConfig } from './providers/openrouter/types';
import { kiloRoutesExhaustedFor } from '@kilocode/web-shared/lib/ai-gateway/kilo-routes-exhausted';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';

/**
 * Whether the BYOK-only rules leave no route Kilo pays for. Supply `partner` only when a partner
 * may serve outside `providers`. The served id locates the partner; the rules use the requested id.
 */
export function createByokOnlyModelCheck(isNonTrialEnterprise: () => Promise<boolean>) {
  const exhausted = kiloRoutesExhaustedFor(isNonTrialEnterprise);
  return async (
    modelId: string,
    providers: Iterable<string> | undefined,
    partner?: {
      servedModelId: string;
      apiKind?: GatewayChatApiKind | null;
      requestProvider?: OpenRouterProviderConfig;
    }
  ): Promise<boolean> => {
    if (!(await exhausted(modelId, providers))) return false;
    if (!partner) return true;
    const partnerLlm = await findPartnerCustomLlm(partner.servedModelId);
    if (
      !partnerLlm ||
      !providerSettingsAllowPartner(partnerLlm, partner.requestProvider, undefined)
    )
      return true;
    if (partner.apiKind && !getCustomLlmApiKinds(partnerLlm.definition).includes(partner.apiKind))
      return true;
    return await exhausted(modelId, [partnerLlm.definition.partner.inference_provider]);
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
  const requiresByok = createByokOnlyModelCheck(
    organization?.isNonTrialEnterprise ?? (async () => false)
  );
  const requestProvider: OpenRouterProviderConfig | undefined = organization?.denyDataCollection
    ? { data_collection: 'deny' }
    : undefined;
  const visible: OpenRouterCatalogModel[] = [];
  for (const model of models) {
    if (model.hasUserByokAvailable) {
      visible.push(model);
      continue;
    }
    const allowed = organization?.allowedProvidersByModel.get(model.id);
    // A partner can be absent from the catalog snapshot but cannot serve outside a policy allow-list.
    const partner = allowed
      ? undefined
      : { servedModelId: model.alias_target ?? model.id, requestProvider };
    if (!(await requiresByok(model.id, allowed ?? model.inference_provider_ids, partner))) {
      visible.push(model);
    }
  }
  return visible;
}
