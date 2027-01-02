const APPLY_PATCH_FILE_HEADER_RE = /^\*\*\* (Add|Update|Delete) File: ([^\r\n\u2028\u2029]+)\r?$/;
const APPLY_PATCH_MOVE_HEADER_RE = /^\*\*\* Move to: ([^\r\n\u2028\u2029]+)\r?$/;
const APPLY_PATCH_HEADER_RE =
  /(?:^|\n)(?:\*\*\* (?:(?:Add|Update|Delete) File: ([^\r\n\u2028\u2029]+)|Move to: ([^\r\n\u2028\u2029]+))|[^\S\r\n]*\*\*\* (Begin Patch|End Patch)[^\S\r\n]*)\r?(?=\n|$)/g;
export type ApplyPatchFileHeader = { operation: 'add' | 'update' | 'delete'; path: string };
export type ReadApplyPatchPathsOptions = {
  limit?: number;
  maxPathLength?: number;
  requireEnvelope?: boolean;
  includeMoveTo?: boolean;
  unique?: boolean;
};
export function readApplyPatchEnvelopeMarker(line: string): 'begin' | 'end' | null {
  const marker = line.trim();
  return marker === '*** Begin Patch' ? 'begin' : marker === '*** End Patch' ? 'end' : null;
}
export function findApplyPatchEnvelope(
  lines: readonly string[]
): { begin: number; end: number } | null {
  const begin = lines.findIndex(line => readApplyPatchEnvelopeMarker(line ?? '') === 'begin');
  const end = lines.findIndex(line => readApplyPatchEnvelopeMarker(line ?? '') === 'end');
  return begin !== -1 && end > begin ? { begin, end } : null;
}
export function readApplyPatchFileHeader(line: string): ApplyPatchFileHeader | null {
  const match = APPLY_PATCH_FILE_HEADER_RE.exec(line);
  const path = match?.[2]?.trim();
  const operation = match?.[1]?.toLowerCase() as ApplyPatchFileHeader['operation'] | undefined;
  return operation && path ? { operation, path } : null;
}
export function readApplyPatchMoveHeader(line: string): string | null {
  const match = APPLY_PATCH_MOVE_HEADER_RE.exec(line);
  return match?.[1]?.trim() || null;
}
export function readApplyPatchPaths(
  patchText: string,
  options: ReadApplyPatchPathsOptions = {}
): string[] {
  const {
    limit = Number.POSITIVE_INFINITY,
    maxPathLength = Number.POSITIVE_INFINITY,
    requireEnvelope = false,
    includeMoveTo = true,
    unique = true,
  } = options;
  if (limit <= 0) return [];
  const seen = unique ? new Set<string>() : null;
  const paths: string[] = [];
  const record = (rawPath: string): boolean => {
    const path = rawPath.trim();
    if (!path || path.length > maxPathLength || seen?.has(path)) return false;
    seen?.add(path);
    paths.push(path);
    return paths.length >= limit;
  };
  let inEnvelope = false;
  for (const match of patchText.matchAll(APPLY_PATCH_HEADER_RE)) {
    const marker = match[3];
    if (marker) {
      if (!requireEnvelope) continue;
      if (marker === 'Begin Patch') inEnvelope = true;
      else if (inEnvelope) return paths;
      continue;
    }
    if (requireEnvelope && !inEnvelope) continue;
    if (match[2] !== undefined && !includeMoveTo) continue;
    const path = match[1] ?? match[2] ?? '';
    if (!path) continue;
    if (requireEnvelope) {
      if (paths.length < limit) record(path);
    } else if (record(path)) {
      return paths;
    }
  }
  return requireEnvelope ? [] : paths;
}
