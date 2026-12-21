/**
 * Matches OpenRouter model ids against a list of unavailable model ids.
 *
 * OpenRouter appends colon-delimited variants after the model slug. Colons
 * before the final slash belong to the namespace (for example
 * `synthetic/hf:vendor/model`) and are not variant separators. A bare entry
 * blocks the model and every variant of it; a suffixed entry blocks any variant
 * that includes every listed suffix.
 */
export type UnavailableModelIdParts = {
  base: string;
  variants: string[];
};

type UnavailableModelEntry = {
  blocksBare: boolean;
  requiredVariants: string[][];
};

type UnavailableModelMatcher = ReadonlyMap<string, UnavailableModelEntry>;

const matchers = new WeakMap<ReadonlySet<string>, UnavailableModelMatcher>();

export function parseUnavailableModelIdParts(modelId: string): UnavailableModelIdParts {
  const normalized = modelId.trim().toLowerCase();
  const colonIndex = normalized.indexOf(':', normalized.lastIndexOf('/') + 1);
  if (colonIndex === -1) return { base: normalized, variants: [] };
  return {
    base: normalized.slice(0, colonIndex).trim(),
    variants: normalized
      .slice(colonIndex + 1)
      .split(':')
      .map(variant => variant.trim())
      .filter(variant => variant.length > 0),
  };
}

function matcherFor(unavailableModelIds: ReadonlySet<string>): UnavailableModelMatcher {
  const cached = matchers.get(unavailableModelIds);
  if (cached) return cached;

  const matcher = new Map<string, UnavailableModelEntry>();
  for (const unavailableModelId of unavailableModelIds) {
    const { base, variants } = parseUnavailableModelIdParts(unavailableModelId);
    const entry = matcher.get(base) ?? { blocksBare: false, requiredVariants: [] };
    if (variants.length === 0) {
      entry.blocksBare = true;
    } else {
      entry.requiredVariants.push(variants);
    }
    matcher.set(base, entry);
  }
  matchers.set(unavailableModelIds, matcher);
  return matcher;
}

export function isModelInUnavailableSet(
  unavailableModelIds: ReadonlySet<string>,
  modelId: string
): boolean {
  const { base, variants } = parseUnavailableModelIdParts(modelId);
  const entry = matcherFor(unavailableModelIds).get(base);
  if (!entry) return false;
  if (entry.blocksBare) return true;
  if (variants.length === 0) return false;
  return entry.requiredVariants.some(required =>
    required.every(variant => variants.includes(variant))
  );
}
