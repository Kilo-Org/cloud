import type { ByokOnlyProviderRule, ByokOnlyProvidersConfig } from '@kilocode/db/schema-types';

/** Used while `ai_gateway_config.byok_only_providers` is not stored: no provider is BYOK-only. */
export const EMPTY_BYOK_ONLY_PROVIDERS_CONFIG: ByokOnlyProvidersConfig = { rules: [] };

/** The rule fields that decide which models and providers it covers. */
export type ByokOnlyProviderMatch = Pick<
  ByokOnlyProviderRule,
  'includes' | 'excludes' | 'providers'
>;

type ByokOnlyModelMatcher = {
  includes: readonly string[];
  excludes?: readonly string[] | undefined;
};

/** The rules that apply to a caller: every rule, or for a non-trial enterprise organization only those that include it. */
export function byokOnlyProviderRulesFor(
  config: ByokOnlyProvidersConfig,
  isNonTrialEnterprise: boolean
): ByokOnlyProviderMatch[] {
  return config.rules
    .filter(rule => !isNonTrialEnterprise || rule.includePaidEnterprise)
    .map(({ includes, excludes, providers }) => ({
      includes,
      ...(excludes && { excludes }),
      providers,
    }));
}

export function matchesByokOnlyModel(rule: ByokOnlyModelMatcher, modelId: string): boolean {
  return (
    rule.includes.some(substring => modelId.includes(substring)) &&
    !rule.excludes?.some(substring => modelId.includes(substring))
  );
}

/** The providers the rules keep the model from on Kilo's accounts, without duplicates. */
export function byokOnlyProvidersForModel(
  rules: readonly ByokOnlyProviderMatch[],
  modelId: string
): string[] {
  const matching = rules.filter(rule => matchesByokOnlyModel(rule, modelId));
  return [...new Set(matching.flatMap(rule => rule.providers))];
}

/** The providers Kilo does not route the model to on its own accounts for this caller. */
export function resolveByokOnlyProviders(
  config: ByokOnlyProvidersConfig,
  modelId: string,
  isNonTrialEnterprise: boolean
): string[] {
  return byokOnlyProvidersForModel(byokOnlyProviderRulesFor(config, isNonTrialEnterprise), modelId);
}
