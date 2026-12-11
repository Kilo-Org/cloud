import { REASONING_EFFORTS, type ReasoningEffort } from '@kilocode/app-shared/model-variants';
import type { OpenCodeSettings, ReasoningOption } from '@kilocode/db/schema-types';

const VERBOSITIES = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

type Verbosity = (typeof VERBOSITIES)[number];

/** The OpenRouter-shaped variant values Kilo CLI v1 clients before v7.8.30 read. */
type ModelVariant = {
  verbosity?: Verbosity;
  reasoning?: { enabled?: boolean; effort?: ReasoningEffort };
};

type VariantEffort = {
  /** The legacy variant key clients send, e.g. `instant`, `thinking` or `high`. */
  key: string;
  effort: ReasoningEffort;
  /** False for the on/off variants (`instant`, `thinking`), which carry no effort level. */
  isEffort: boolean;
};

const thinkingVariant = (): VariantEffort => ({ key: 'thinking', effort: 'high', isEffort: false });
const instantVariant = (): VariantEffort => ({ key: 'instant', effort: 'none', isEffort: false });

function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value);
}

function isVerbosity(value: string): value is Verbosity {
  return (VERBOSITIES as readonly string[]).includes(value);
}

function isOptionObject(value: unknown): value is { type?: unknown; values?: unknown } {
  return typeof value === 'object' && value !== null;
}

/**
 * The legacy variants the options offer, in order. `[]` (reasoning that is always on) keeps a
 * single `thinking` variant, a lone toggle becomes `instant`/`thinking`, and a toggle next to
 * effort values adds a `none` effort. Unknown entries and effort values (e.g. `budget_tokens`,
 * `default`) are dropped one by one.
 */
function getReasoningOptionVariantEfforts(options: readonly unknown[]): VariantEffort[] {
  if (options.length === 0) {
    return [thinkingVariant()];
  }
  const toggle = options.some(option => isOptionObject(option) && option.type === 'toggle');
  const efforts = [
    ...new Set(
      options.flatMap(option =>
        isOptionObject(option) && option.type === 'effort' && Array.isArray(option.values)
          ? option.values.filter(isReasoningEffort)
          : []
      )
    ),
  ];
  if (efforts.length === 0) {
    return toggle ? [instantVariant(), thinkingVariant()] : [];
  }
  if (toggle && !efforts.includes('none')) {
    efforts.unshift('none');
  }
  return efforts.map(effort => ({ key: effort, effort, isEffort: true }));
}

function toVariant(effort: ReasoningEffort, includeVerbosity: boolean): ModelVariant {
  const verbosity = includeVerbosity && isVerbosity(effort) ? effort : undefined;
  return { reasoning: { enabled: effort !== 'none', effort }, ...(verbosity && { verbosity }) };
}

/**
 * Builds the OpenRouter-shaped variants from `reasoning_options`. Effort variants of Anthropic
 * models also get the matching verbosity, which the gateway maps to Anthropic's `effort`
 * parameter; on/off variants never carry it. Undefined when the options offer no variant.
 */
function reasoningOptionsToVariants(
  options: readonly unknown[] | null | undefined,
  aiSdkProvider: string | null | undefined
): Record<string, ModelVariant> | undefined {
  const efforts = options ? getReasoningOptionVariantEfforts(options) : [];
  if (efforts.length === 0) {
    return undefined;
  }
  return Object.fromEntries(
    efforts.map(({ key, effort, isEffort }) => [
      key,
      toVariant(effort, aiSdkProvider === 'anthropic' && isEffort),
    ])
  );
}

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
 * Kilo v2 derives its variants from `reasoning_options` with `@kilocode/app-shared/model-variants`
 * instead, so this can go once those clients are gone.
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
