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

export type ModelVariant = {
  reasoning?: { enabled?: boolean; effort?: ReasoningEffort };
};

/** The `opencode` settings of a catalog model that variants derive from. */
export type ModelVariantSource<V = unknown> = {
  ai_sdk_provider?: string | null;
  reasoning_options?: readonly unknown[] | null;
  variants?: Readonly<Record<string, V>> | null;
};

function isReasoningEffort(value: unknown): value is ReasoningEffort {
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
 * The Claude family details Kilo v2's protocol rules read from the model id. Undefined for ids
 * that name no Claude family, which then keep the protocol's plain rules.
 */
function claudeThinking(modelID: string | null | undefined): ClaudeThinking | undefined {
  if (!modelID) return undefined;
  // Kilo v2 bounds the minor to two digits and requires a separator after the version, so a
  // release date such as `claude-sonnet-4-20250514` reads as 4.0, not as minor 20250514.
  const familyFirst =
    /(?:(?:claude-)?(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[.-](\d{1,2}))?(?:[.@-]|$))/i.exec(
      modelID
    );
  const versionFirst =
    /claude-(\d+)(?:[.-](\d{1,2}))?-(opus|sonnet|haiku|fable|mythos)(?:[.@-]|$)/i.exec(modelID);
  // A version-first id such as `claude-3-7-sonnet-...` also contains a family segment after the
  // version; prefer the version-first parse, which reads 3.7 instead of the trailing date.
  const version = versionFirst
    ? { family: versionFirst[3], major: versionFirst[1], minor: versionFirst[2] }
    : familyFirst
      ? { family: familyFirst[1], major: familyFirst[2], minor: familyFirst[3] }
      : undefined;
  const family = version?.family?.toLowerCase();
  // Fable and Mythos cannot turn reasoning off on any version, including versionless aliases
  // such as `claude-fable-latest` and `claude-mythos-preview`.
  const always =
    family === 'fable' || family === 'mythos' || /[/-](fable|mythos)([.-]|$)/i.test(modelID);
  if (!family && !always) return undefined;
  const major = Number(version?.major ?? Number.NaN);
  const minor = Number(version?.minor ?? 0);
  return {
    manual: (major === 3 && minor === 7) || (major === 4 && minor < 6),
    always,
    opus45: family === 'opus' && major === 4 && minor === 5,
  };
}

type VariantKey = { key: string; effort: ReasoningEffort };

// Every call returns its own entries so a caller cannot poison a later call by mutating them.
const OFF = (): VariantKey => ({ key: 'none', effort: 'none' });
const ON = (): VariantKey => ({ key: 'thinking', effort: 'high' });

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

function toVariant(key: string): ModelVariant {
  const effort = key === 'thinking' ? 'high' : (key as ReasoningEffort);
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
  return Object.fromEntries(keys.map(({ key }) => [key, toVariant(key)]));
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
