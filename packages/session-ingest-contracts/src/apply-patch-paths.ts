const APPLY_PATCH_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)\r?$/gm;

/** First-seen unique trimmed paths from apply-patch file headers, skipping empty paths. */
export function readApplyPatchPaths(patchText: string): string[] {
  const matches = [...patchText.matchAll(APPLY_PATCH_HEADER)];
  return [...new Set(matches.map(match => match[1]?.trim() ?? '').filter(Boolean))];
}
