/**
 * Reasoning variants of a Kilo catalog model, computed from its `opencode.reasoning_options`.
 *
 * The catalog still sends the OpenRouter-shaped `opencode.variants` that older Kilo CLI v1
 * clients use verbatim, but that field is legacy: current clients derive variants from
 * `reasoning_options` and fall back to `variants` only when a model has no options (for example
 * admin-authored custom LLM variants). Readers use these helpers so they keep working once the
 * catalog stops deriving `variants`. The derivation mirrors Kilo CLI v1's `legacyVariants`.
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

const THINKING_VARIANT: VariantEffort = { key: 'thinking', effort: 'high', isEffort: false };
const ALWAYS_ON_VARIANTS: readonly VariantEffort[] = [THINKING_VARIANT];
const TOGGLE_VARIANTS: readonly VariantEffort[] = [
  { key: 'instant', effort: 'none', isEffort: false },
  THINKING_VARIANT,
];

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
    return [...ALWAYS_ON_VARIANTS];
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
    return toggle ? [...TOGGLE_VARIANTS] : [];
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
 * A catalog model's variants: derived from `reasoning_options` when the model has them,
 * otherwise its explicit legacy `variants`.
 */
export function getModelVariants<V>(
  opencode: ModelVariantSource<V> | null | undefined
): Readonly<Record<string, V | ModelVariant>> | undefined {
  if (!opencode) {
    return undefined;
  }
  if (opencode.reasoning_options) {
    return reasoningOptionsToVariants(opencode.reasoning_options, opencode.ai_sdk_provider);
  }
  return opencode.variants ?? undefined;
}

/** The keys of {@link getModelVariants}, in catalog order. */
export function getModelVariantKeys(opencode: ModelVariantSource | null | undefined): string[] {
  return Object.keys(getModelVariants(opencode) ?? {});
}
