const APPLY_PATCH_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)\r?$/gm;

export interface ReadApplyPatchPathsOptions {
  /** Stop after this many unique valid paths. Unbounded by default. */
  limit?: number;
  /** Skip paths longer than this many characters. Unbounded by default. */
  maxPathLength?: number;
}

/**
 * First-seen unique trimmed paths from apply-patch file headers, skipping empty paths.
 * Stops scanning once `limit` unique paths are collected.
 */
export function readApplyPatchPaths(
  patchText: string,
  {
    limit = Number.POSITIVE_INFINITY,
    maxPathLength = Number.POSITIVE_INFINITY,
  }: ReadApplyPatchPathsOptions = {}
): string[] {
  if (limit <= 0) return [];
  const paths = new Set<string>();
  for (const match of patchText.matchAll(APPLY_PATCH_HEADER)) {
    const path = match[1]?.trim();
    if (!path || path.length > maxPathLength) continue;
    paths.add(path);
    if (paths.size >= limit) break;
  }
  return [...paths];
}
