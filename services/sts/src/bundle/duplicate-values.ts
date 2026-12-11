import type { FolderCopy } from './resolve';

/** Reviewed exceptions are unordered pairs of full manager paths (including the secret name). */
const ALLOWED_EQUAL_PAIRS: ReadonlyArray<readonly [string, string]> = [];

const allowedPairs = new Set(ALLOWED_EQUAL_PAIRS.map(pair => JSON.stringify([...pair].sort())));

export function scanDuplicateValues(copies: Iterable<FolderCopy>): {
  groups: string[][];
  resolvedReferences: string[];
} {
  const byValue = new Map<string, string | string[]>();
  const resolvedReferences: string[] = [];
  for (const copy of copies) {
    const refused = new Set(copy.refused.map(row => `${row.path}/${row.name}`));
    for (const entry of copy.entries) {
      const row = `${entry.path}/${entry.name}`;
      // Scan manager rows, not last-good values kept to serve bundles.
      if (refused.has(row)) continue;
      if (entry.sharedTarget !== undefined) {
        resolvedReferences.push(`${row} -> /shared/${entry.sharedTarget}`);
      } else if (entry.value !== '') {
        const group = byValue.get(entry.value);
        if (group === undefined) byValue.set(entry.value, row);
        else if (Array.isArray(group)) group.push(row);
        else byValue.set(entry.value, [group, row]);
      }
    }
  }

  const groups: string[][] = [];
  for (const group of byValue.values()) {
    if (!Array.isArray(group)) continue;
    group.sort();
    // An approved pair must not hide a third row that duplicates its value.
    if (
      allowedPairs.size === 0 ||
      group.some((row, i) =>
        group.some((peer, j) => j > i && !allowedPairs.has(JSON.stringify([row, peer])))
      )
    ) {
      groups.push(group);
    }
  }
  groups.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { groups, resolvedReferences: resolvedReferences.sort() };
}
