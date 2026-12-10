import {
  getReasoningOptionVariantEfforts,
  reasoningOptionsToVariants,
} from '@kilocode/app-shared/model-variants';
import type { OpenCodeSettings, ReasoningEffort, ReasoningOption } from '@kilocode/db/schema-types';

/**
 * The efforts a client can select from the options, the same set the legacy variants offer: a
 * toggle stands for `none` and, without effort values, `high`. Undefined when the options do not
 * say, which is the case for `[]` (reasoning that is always on) and for effort options without
 * concrete values.
 */
export function getSupportedReasoningEfforts(
  options: readonly ReasoningOption[] | undefined
): ReadonlySet<ReasoningEffort> | undefined {
  if (!options?.length) {
    return undefined;
  }
  const efforts = getReasoningOptionVariantEfforts(options).map(({ effort }) => effort);
  return efforts.length > 0 ? new Set(efforts) : undefined;
}

/**
 * Builds the OpenRouter-shaped `variants` that Kilo CLI v1 clients before v7.8.30 send verbatim.
 * Readers in this repository derive variants from `reasoning_options` with
 * `@kilocode/app-shared/model-variants` instead, so this can go once those clients are gone.
 */
export function toLegacyVariants(
  options: readonly ReasoningOption[] | undefined,
  aiSdkProvider: OpenCodeSettings['ai_sdk_provider']
): OpenCodeSettings['variants'] {
  return reasoningOptionsToVariants(options, aiSdkProvider);
}

export function withLegacyVariants(settings: OpenCodeSettings): OpenCodeSettings {
  if (settings.variants) {
    return settings;
  }
  const variants = toLegacyVariants(settings.reasoning_options, settings.ai_sdk_provider);
  return variants ? { ...settings, variants } : settings;
}
