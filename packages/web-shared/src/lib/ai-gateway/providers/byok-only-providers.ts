import type { ByokOnlyProviderRule, ByokOnlyProvidersConfig } from '@kilocode/db/schema-types';

/**
 * Used while `ai_gateway_config.byok_only_providers` is not stored. OpenAI models (not gpt-oss)
 * never go to Amazon Bedrock, and Claude goes to Anthropic only for non-trial enterprise
 * organizations.
 */
export const DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG: ByokOnlyProvidersConfig = {
  rules: [
    {
      includes: ['openai', 'gpt'],
      excludes: ['gpt-oss'],
      providers: ['amazon-bedrock'],
      includePaidEnterprise: true,
    },
    { includes: ['claude'], providers: ['anthropic'], includePaidEnterprise: false },
  ],
};

/** The rule fields that decide which models and providers it covers. */
export type ByokOnlyProviderMatch = Pick<
  ByokOnlyProviderRule,
  'includes' | 'excludes' | 'providers'
>;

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

function matchesModel(rule: ByokOnlyProviderMatch, modelId: string): boolean {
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
  return [
    ...new Set(rules.filter(rule => matchesModel(rule, modelId)).flatMap(rule => rule.providers)),
  ];
}

/** The providers Kilo does not route the model to on its own accounts for this caller. */
export function resolveByokOnlyProviders(
  config: ByokOnlyProvidersConfig,
  modelId: string,
  isNonTrialEnterprise: boolean
): string[] {
  return byokOnlyProvidersForModel(byokOnlyProviderRulesFor(config, isNonTrialEnterprise), modelId);
}
