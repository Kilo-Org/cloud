import type { ByokOnlyProvidersConfig } from '@kilocode/db/schema-types';
import { getByokOnlyProvidersConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { VIRTUAL_PROVIDER } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { matchesByokOnlyModel } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';

/** A BYOK-only rule compiled once per request for synchronous model/provider evaluation. */
export type CompiledByokOnlyRule = {
  includes: readonly string[];
  excludes: readonly string[] | undefined;
  providers: ReadonlySet<string>;
};

/** The compiled rules for both caller kinds: all rules, and those included for enterprises. */
export type CompiledByokOnlyRules = {
  all: readonly CompiledByokOnlyRule[];
  nonTrialEnterprise: readonly CompiledByokOnlyRule[];
};

/** Compiles the configured rules once so every model in a request reuses the same sets. */
export function compileByokOnlyRules(config: ByokOnlyProvidersConfig): CompiledByokOnlyRules {
  const all: CompiledByokOnlyRule[] = [];
  const nonTrialEnterprise: CompiledByokOnlyRule[] = [];
  for (const rule of config.rules) {
    const compiled: CompiledByokOnlyRule = {
      includes: rule.includes,
      excludes: rule.excludes,
      providers: new Set(rule.providers.map(provider => normalizeInferenceProviderId(provider))),
    };
    all.push(compiled);
    if (rule.includePaidEnterprise) nonTrialEnterprise.push(compiled);
  }
  return { all, nonTrialEnterprise };
}

/** Whether the routes include at least one provider a BYOK-only rule can apply to. */
export function hasNonVirtualProvider(
  eligibleProviderRoutes: Iterable<string> | undefined
): boolean {
  if (!eligibleProviderRoutes) return false;
  for (const provider of eligibleProviderRoutes) {
    if (provider !== VIRTUAL_PROVIDER.slug) return true;
  }
  return false;
}

function isProviderCovered(
  rules: readonly CompiledByokOnlyRule[],
  modelId: string,
  provider: string
): boolean {
  const normalizedProviderId = normalizeInferenceProviderId(provider);
  for (const rule of rules) {
    if (matchesByokOnlyModel(rule, modelId) && rule.providers.has(normalizedProviderId))
      return true;
  }
  return false;
}

/**
 * Whether compiled BYOK-only rules block every known eligible provider. Synchronous and
 * allocation-free per model so a whole catalog can be evaluated in one tick.
 */
export function isExhaustedByByokOnlyRules(
  rules: readonly CompiledByokOnlyRule[],
  modelId: string,
  eligibleProviderRoutes: Iterable<string> | undefined
): boolean {
  if (!eligibleProviderRoutes) return false;
  let hasNonVirtual = false;
  for (const provider of eligibleProviderRoutes) {
    if (provider === VIRTUAL_PROVIDER.slug) continue;
    hasNonVirtual = true;
    if (!isProviderCovered(rules, modelId, provider)) return false;
  }
  return hasNonVirtual;
}

/** Whether the ordered exemptions keep the model served; the callback runs only when decisive. */
export async function isBlockedByByokOnlyRules(
  rules: CompiledByokOnlyRules,
  modelId: string,
  routes: Iterable<string> | undefined,
  isNonTrialEnterprise: () => Promise<boolean>
): Promise<boolean> {
  if (!isExhaustedByByokOnlyRules(rules.all, modelId, routes)) return false;
  if (await isCustomLlm(modelId)) return false;
  if (isExhaustedByByokOnlyRules(rules.nonTrialEnterprise, modelId, routes)) return true;
  return !(await isNonTrialEnterprise());
}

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
  let compiled: CompiledByokOnlyRules | undefined;
  return async (
    modelId: string,
    eligibleProviderRoutes: Iterable<string> | undefined
  ): Promise<boolean> => {
    if (!eligibleProviderRoutes) return false;
    const routes =
      Array.isArray(eligibleProviderRoutes) || eligibleProviderRoutes instanceof Set
        ? eligibleProviderRoutes
        : Array.from(eligibleProviderRoutes);
    if (!hasNonVirtualProvider(routes)) return false;
    const byokOnlyProvidersConfig = await (config ??= getByokOnlyProvidersConfig());
    if (onConfigLoaded && reportedConfig !== byokOnlyProvidersConfig) {
      reportedConfig = byokOnlyProvidersConfig;
      onConfigLoaded(byokOnlyProvidersConfig);
    }
    const rules = (compiled ??= compileByokOnlyRules(byokOnlyProvidersConfig));
    return isBlockedByByokOnlyRules(rules, modelId, routes, isNonTrialEnterprise);
  };
}
