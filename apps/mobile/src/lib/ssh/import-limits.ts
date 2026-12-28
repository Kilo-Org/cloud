/** The rows of one kind an import may carry. */
export const MAX_IMPORT_ROWS = 1000;

/** The longest route an imported host may take through its jump hosts. */
export const MAX_JUMP_DEPTH = 32;

/**
 * Whether every host reaches one that jumps nowhere, inside
 * {@link MAX_JUMP_DEPTH}. `jumps` holds each host's jump host, or null for a
 * direct one; a jump to a host the map does not hold is a broken chain. Each host
 * is walked once, because the depth of a finished chain is kept. `starts` limits
 * the check to the chains of those hosts, so an import answers for its own.
 */
export function jumpChainsEnd(
  jumps: ReadonlyMap<string, string | null>,
  starts: Iterable<string> = jumps.keys()
): boolean {
  const depths = new Map<string, number>();
  for (const start of starts) {
    const path = new Set<string>();
    let current: string | null = start;
    while (current !== null && !depths.has(current)) {
      const next: string | null | undefined = jumps.get(current);
      if (next === undefined || path.has(current)) {
        return false;
      }
      path.add(current);
      current = next;
    }
    let depth = current === null ? -1 : (depths.get(current) ?? -1);
    // Hermes has no `toReversed`; the spread is this walk's own copy.
    // eslint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed()
    for (const host of [...path].reverse()) {
      depth += 1;
      if (depth > MAX_JUMP_DEPTH) {
        return false;
      }
      depths.set(host, depth);
    }
  }
  return true;
}
