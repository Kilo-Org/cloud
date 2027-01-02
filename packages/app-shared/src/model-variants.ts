/**
 * Reasoning variant keys of a Kilo catalog model, computed from its `opencode.reasoning_options`
 * the way Kilo v2's `Variant.resolve` offers them.
 *
 * `opencode.variants` is the legacy OpenRouter-shaped list that Kilo CLI v1 releases before
 * v7.8.30 send verbatim. Kilo v2 derives its own variants from `reasoning_options` and only
 * falls back to `variants` when a model has no options (admin-authored custom variants). Readers
 * that build a picker or send a variant to a v2 runtime use this module; the gateway keeps the
 * legacy list for the old clients (`providers/legacy-variants.ts`).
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

export * from './model-catalog-schemas';
export * from './model-favorites';
export { formatShortModelDisplayName } from './model-display-name';
export { modelNameWithRetirement, retirementNoteSuffix } from './model-retirement-note';

export type ModelVariant = {
  reasoning?: { enabled?: boolean; effort?: ReasoningEffort };
};

/** The `opencode` settings of a catalog model that variants derive from. */
export type ModelVariantSource<V = unknown> = {
  ai_sdk_provider?: string | null | undefined;
  reasoning_options?: readonly unknown[] | null | undefined;
  variants?: Readonly<Record<string, V>> | null | undefined;
};

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value);
}

function isOptionObject(value: unknown): value is { type?: unknown; values?: unknown } {
  return typeof value === 'object' && value !== null;
}

type ClaudeThinking = {
  /** Thinking takes a token budget instead of the adaptive control (Claude 3.7 and 4.x < 4.6). */
  manual: boolean;
  /** Reasoning cannot be turned off (Fable, Mythos). */
  always: boolean;
  /** Opus 4.5 keeps its effort list next to a manual thinking budget. */
  opus45: boolean;
};

/**
 * The Claude family details Kilo v2's protocol rules read from the model id. Mirrors the pinned
 * runtime: the family-first match wins when both patterns match, and the minor is not bounded, so
 * a release-date suffix such as `-20250514` reads as a large minor version.
 */
function claudeThinking(modelID: string | null | undefined): ClaudeThinking | undefined {
  if (!modelID) return undefined;
  const familyFirst = /(?:claude-)?(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[.-](\d+))?/i.exec(
    modelID
  );
  const versionFirst = /claude-(\d+)(?:[.-](\d+))?-(opus|sonnet|haiku|fable|mythos)/i.exec(modelID);
  const family = (familyFirst?.[1] ?? versionFirst?.[3])?.toLowerCase();
  const major = Number(familyFirst?.[2] ?? versionFirst?.[1]);
  const minor = Number(familyFirst?.[3] ?? versionFirst?.[2] ?? 0);
  return {
    manual: (major === 3 && minor === 7) || (major === 4 && minor < 6),
    always:
      family === 'fable' || family === 'mythos' || modelID.toLowerCase().includes('mythos-preview'),
    opus45: family === 'opus' && major === 4 && minor === 5,
  };
}

type VariantKey = { key: string; effort: ReasoningEffort };

const THINKING_VARIANT_KEY = 'thinking';
const THINKING_VARIANT_EFFORT: ReasoningEffort = 'high';

/** The catalog effort a variant key selects; undefined for keys outside the catalog set. */
export function reasoningEffortForVariantKey(key: string): ReasoningEffort | undefined {
  if (key === THINKING_VARIANT_KEY) return THINKING_VARIANT_EFFORT;
  return isReasoningEffort(key) ? key : undefined;
}

// Every call returns its own entries so a caller cannot poison a later call by mutating them.
const OFF = (): VariantKey => ({ key: 'none', effort: 'none' });
const ON = (): VariantKey => ({ key: THINKING_VARIANT_KEY, effort: THINKING_VARIANT_EFFORT });

/**
 * The keys Kilo v2 resolves for `reasoning_options`, in v2's order:
 *
 * - `[]` (reasoning that is always on) has no configurable variants.
 * - A toggle is `none` and `thinking`, except where the protocol only takes effort values
 *   (`openai`) and for always-on Claude, which has no off control.
 * - Effort values keep their names. Manual-thinking Claude resolves only `high` and `max`;
 *   always-on Claude drops `none`; Opus 4.5 keeps its values.
 * - A toggle beside effort values contributes only `none`.
 *
 * Unknown entries and effort values (for example `budget_tokens` and `default`) are dropped.
 */
export function reasoningOptionsToVariantKeys(
  options: readonly unknown[],
  aiSdkProvider?: string | null,
  modelID?: string | null
): VariantKey[] {
  if (options.length === 0) return [];
  const claude = aiSdkProvider === 'anthropic' ? claudeThinking(modelID) : undefined;
  const toggle = options.some(option => isOptionObject(option) && option.type === 'toggle');
  const hasEffort = options.some(option => isOptionObject(option) && option.type === 'effort');
  const efforts = [
    ...new Set(
      options.flatMap(option =>
        isOptionObject(option) && option.type === 'effort' && Array.isArray(option.values)
          ? option.values.filter(isReasoningEffort)
          : []
      )
    ),
  ];
  // v2's protocols that take only efforts ignore a toggle control, and so does always-on Claude.
  const toggleOffered = toggle && aiSdkProvider !== 'openai' && !claude?.always;
  if (!hasEffort) return toggleOffered ? [OFF(), ON()] : [];
  const effortKeys: VariantKey[] = (() => {
    if (claude?.manual && !claude.opus45) {
      return [
        { key: 'high', effort: 'high' },
        { key: 'max', effort: 'max' },
      ];
    }
    return (claude?.always ? efforts.filter(effort => effort !== 'none') : efforts).map(effort => ({
      key: effort,
      effort,
    }));
  })();
  const keys = toggleOffered ? [OFF(), ...effortKeys] : effortKeys;
  return keys.filter(
    (variant, index) => keys.findIndex(other => other.key === variant.key) === index
  );
}

function toVariant({ key, effort }: VariantKey): ModelVariant {
  return { reasoning: { enabled: key !== 'none', effort } };
}

/**
 * Builds the variant record from `reasoning_options`. Undefined when the options offer no
 * variant, which is the case for `[]` (reasoning that is always on).
 */
export function reasoningOptionsToVariants(
  options: readonly unknown[] | null | undefined,
  aiSdkProvider?: string | null,
  modelID?: string | null
): Record<string, ModelVariant> | undefined {
  const keys = options ? reasoningOptionsToVariantKeys(options, aiSdkProvider, modelID) : [];
  if (keys.length === 0) return undefined;
  return Object.fromEntries(keys.map(variant => [variant.key, toVariant(variant)]));
}

/**
 * A catalog model's variants: derived from its `reasoning_options` when it has them, otherwise
 * its explicit `variants`. Kilo v2 serves explicit variants only for models without reasoning
 * options, so the same precedence applies here.
 */
export function getModelVariants<V>(
  opencode: ModelVariantSource<V> | null | undefined,
  modelID?: string | null
): Readonly<Record<string, V | ModelVariant>> | undefined {
  if (!opencode) {
    return undefined;
  }
  if (Array.isArray(opencode.reasoning_options)) {
    return reasoningOptionsToVariants(
      opencode.reasoning_options,
      opencode.ai_sdk_provider,
      modelID
    );
  }
  return opencode.variants ?? undefined;
}

/** The keys of {@link getModelVariants}, in catalog order; undefined when it has none. */
export function findModelVariantKeys(
  opencode: ModelVariantSource | null | undefined,
  modelID?: string | null
): string[] | undefined {
  const variants = getModelVariants(opencode, modelID);
  return variants ? Object.keys(variants) : undefined;
}

/** The keys of {@link getModelVariants}, in catalog order. */
export function getModelVariantKeys(
  opencode: ModelVariantSource | null | undefined,
  modelID?: string | null
): string[] {
  return findModelVariantKeys(opencode, modelID) ?? [];
}
