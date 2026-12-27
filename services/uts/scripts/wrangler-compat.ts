/**
 * Wrangler compatibility helpers shared by the config checks and scripts. Wrangler inherits
 * `compatibility_date` and `compatibility_flags` from a file's top level into an env block that
 * omits them, so every reader resolves a block through `compatibilityOf`.
 */
export type CompatibilitySource = {
  compatibility_date?: string;
  compatibility_flags?: readonly string[];
};

export type EffectiveCompatibility = {
  date: string | undefined;
  flags: readonly string[];
};

export function compatibilityOf(
  config: CompatibilitySource,
  block: CompatibilitySource | null | undefined
): EffectiveCompatibility {
  return {
    date: block?.compatibility_date ?? config.compatibility_date,
    flags: block?.compatibility_flags ?? config.compatibility_flags ?? [],
  };
}

export function sameCompatibilityFlags(a: readonly string[], b: readonly string[]): boolean {
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.length === sortedB.length && sortedA.every((flag, i) => flag === sortedB[i]);
}
