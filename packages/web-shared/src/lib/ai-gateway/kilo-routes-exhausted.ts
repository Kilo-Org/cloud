import type { ByokOnlyProvidersConfig } from '@kilocode/db/schema-types';
import { remainingOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import { resolveByokOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import { getByokOnlyProvidersConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { withoutVirtualProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';

/**
 * Whether BYOK-only rules block every known eligible provider. Catalog and Auto checks deliberately
 * ignore partner routes outside that set. `isNonTrialEnterprise` runs only if it changes the answer.
 */
export function kiloRoutesExhaustedFor(
  isNonTrialEnterprise: () => Promise<boolean>,
  onConfigLoaded?: (config: ByokOnlyProvidersConfig) => void
) {
  let config: Promise<ByokOnlyProvidersConfig> | undefined;
  let reportedConfig: ByokOnlyProvidersConfig | undefined;
  return async (
    modelId: string,
    eligibleProviderRoutes: Iterable<string> | undefined
  ): Promise<boolean> => {
    if (!eligibleProviderRoutes) return false;
    const only = withoutVirtualProvider([...eligibleProviderRoutes]);
    if (only.length === 0) return false;
    const byokOnlyProvidersConfig = await (config ??= getByokOnlyProvidersConfig());
    if (onConfigLoaded && reportedConfig !== byokOnlyProvidersConfig) {
      reportedConfig = byokOnlyProvidersConfig;
      onConfigLoaded(byokOnlyProvidersConfig);
    }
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
