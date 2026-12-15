import type { ByokOnlyProvidersConfig } from '@kilocode/db/schema-types';
import { remainingOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import { resolveByokOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import { getByokOnlyProvidersConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { withoutVirtualProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';

/**
 * Whether the BYOK-only rules block every known eligible provider for the model. A partner
 * outside this provider set is checked separately. `isNonTrialEnterprise` is called only when
 * the answer depends on it.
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
