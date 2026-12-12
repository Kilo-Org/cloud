/**
 * Canonical feature names for usage analytics, matching the dbt model that fed
 * the Snowflake usage tables. The API, filters and saved dashboard state use
 * these names; raw `feature.feature` values are mapped to them on output, and a
 * canonical filter value is expanded to every raw value it covers.
 */
const RAW_TO_CANONICAL_FEATURE: Readonly<Record<string, string>> = {
  'kilo-claw': 'kilo_claw',
  kiloclaw: 'kilo_claw',
  slack: 'kilo_bot',
  bot: 'kilo_bot',
  discord: 'kilo_bot',
  'vscode-extension': 'vscode',
  'jetbrains-extension': 'jetbrains',
  cli: 'cli',
  desktop: 'kilo_desktop',
  'cloud-agent': 'cloud_agents',
  'cloud-agent-web': 'cloud_agents',
  autocomplete: 'autocomplete',
  'app-builder': 'app_builder',
  'code-review': 'code_reviews',
  'parallel-agent': 'parallel_agents',
  'security-agent': 'security_agent',
  'agent-manager': 'agent_manager',
  'direct-gateway': 'kilo_gateway',
  openclaw: 'kilo_gateway',
  'gas-town': 'gas_town',
  gastown: 'gas_town',
};

/** Label for usage without a feature. */
export const UNKNOWN_FEATURE = 'unknown';

/** The aliases whose canonical name differs from the raw name, as `[raw, canonical]` pairs. */
export const RENAMED_FEATURES: readonly (readonly [string, string])[] = Object.entries(
  RAW_TO_CANONICAL_FEATURE
).filter(([raw, canonical]) => raw !== canonical);

export function canonicalFeatureName(raw: string | null): string {
  if (raw === null) return UNKNOWN_FEATURE;
  return RAW_TO_CANONICAL_FEATURE[raw] ?? raw;
}

/**
 * Every raw feature value whose canonical name is `canonical`. A raw value is
 * its own canonical name unless it is an alias, so an alias such as
 * `vscode-extension` covers nothing as a filter value. Usage without a feature
 * (`'unknown'`) is not a raw value; callers handle it separately.
 */
export function rawFeatureNamesFor(canonical: string): string[] {
  const aliases = Object.entries(RAW_TO_CANONICAL_FEATURE)
    .filter(([raw, target]) => target === canonical && raw !== canonical)
    .map(([raw]) => raw);
  return canonicalFeatureName(canonical) === canonical ? [canonical, ...aliases] : aliases;
}
