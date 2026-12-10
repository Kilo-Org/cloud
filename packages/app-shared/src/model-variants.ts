/**
 * Reasoning variants of a Kilo catalog model, computed from its `opencode.reasoning_options`.
 *
 * The catalog's OpenRouter-shaped `opencode.variants` is legacy: the gateway derives it from
 * `reasoning_options` for Kilo CLI v1 releases before v7.8.30, which send it verbatim, and keeps
 * admin-authored variants as they are. Readers use these helpers so they keep working once the
 * gateway stops deriving it. The derivation mirrors Kilo CLI v1's `legacyVariants`.
 */

export const REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

const VERBOSITIES = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export type Verbosity = (typeof VERBOSITIES)[number];

export type ModelVariant = {
  verbosity?: Verbosity;
  reasoning?: { enabled?: boolean; effort?: ReasoningEffort };
};

/** The `opencode` settings of a catalog model that variants derive from. */
export type ModelVariantSource<V = unknown> = {
  ai_sdk_provider?: string | null;
  reasoning_options?: readonly unknown[] | null;
  variants?: Readonly<Record<string, V>> | null;
};

export type VariantEffort = {
  /** The variant key clients show and send, e.g. `high` or `thinking`. */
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
 * The variants the options offer, in order. `[]` (reasoning that is always on) keeps a single
 * `thinking` variant, a lone toggle becomes `instant`/`thinking`, and a toggle next to effort
 * values adds a `none` effort. Unknown entries and effort values (e.g. `budget_tokens`,
 * `default`) are dropped one by one.
 */
export function getReasoningOptionVariantEfforts(options: readonly unknown[]): VariantEffort[] {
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
export function reasoningOptionsToVariants(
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
 * A catalog model's variants: its explicit `variants` when it has them, otherwise derived from
 * `reasoning_options`. This is exactly what the gateway serves in `variants` today, and what the
 * Kilo CLI versions this repository runs (Cloud Agent, the auto-routing benchmark) use. Kilo CLI
 * v1 since v7.8.30 prefers `reasoning_options` instead, which only differs for models declaring
 * both, i.e. custom LLMs with admin-authored variants.
 */
export function getModelVariants<V>(
  opencode: ModelVariantSource<V> | null | undefined
): Readonly<Record<string, V | ModelVariant>> | undefined {
  if (!opencode) {
    return undefined;
  }
  return (
    opencode.variants ??
    reasoningOptionsToVariants(opencode.reasoning_options, opencode.ai_sdk_provider)
  );
}

/** The keys of {@link getModelVariants}, in catalog order; undefined when it has none. */
export function findModelVariantKeys(
  opencode: ModelVariantSource | null | undefined
): string[] | undefined {
  const variants = getModelVariants(opencode);
  return variants ? Object.keys(variants) : undefined;
}

/** The keys of {@link getModelVariants}, in catalog order. */
export function getModelVariantKeys(opencode: ModelVariantSource | null | undefined): string[] {
  return findModelVariantKeys(opencode) ?? [];
}
