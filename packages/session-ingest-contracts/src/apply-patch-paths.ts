const APPLY_PATCH_HEADER_SOURCE = String.raw`^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)\r?$`;
const APPLY_PATCH_FILE_HEADER_RE = /^\*\*\* (Add|Update|Delete) File: (.+?)\r?$/;
const APPLY_PATCH_HEADER_RE = new RegExp(APPLY_PATCH_HEADER_SOURCE, 'gm');
export type ApplyPatchFileHeader = { operation: 'add' | 'update' | 'delete'; path: string };
export type ReadApplyPatchPathsOptions = {
  limit?: number;
  maxPathLength?: number;
  requireEnvelope?: boolean;
  includeMoveTo?: boolean;
  unique?: boolean;
};
export type ReadApplyPatchDisplayPathsOptions = Pick<
  ReadApplyPatchPathsOptions,
  'limit' | 'maxPathLength'
>;
export function isApplyPatchToolName(tool: unknown): tool is 'apply_patch' | 'patch' {
  return tool === 'apply_patch' || tool === 'patch';
}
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
  return line.startsWith('*** Move to:') ? line.slice('*** Move to:'.length).trim() : null;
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
  if (!requireEnvelope) {
    for (const match of patchText.matchAll(APPLY_PATCH_HEADER_RE)) {
      if (!includeMoveTo && match[0]?.startsWith('*** Move to:')) continue;
      if (record(match[1] ?? '')) break;
    }
    return paths;
  }
  let limitReached = false;
  for (let pos = 0, inEnvelope = false; ;) {
    const markerIndex = patchText.indexOf('***', pos);
    if (markerIndex === -1) return [];
    const lineStart = patchText.lastIndexOf('\n', markerIndex - 1) + 1;
    const nextNewline = patchText.indexOf('\n', markerIndex);
    const line = patchText.slice(lineStart, nextNewline === -1 ? patchText.length : nextNewline);
    pos = nextNewline === -1 ? patchText.length + 1 : nextNewline + 1;
    const marker = readApplyPatchEnvelopeMarker(line);
    if (marker === 'begin') inEnvelope = true;
    else if (inEnvelope) {
      if (marker === 'end') return paths;
      if (limitReached) continue;
      const headerPath = readApplyPatchFileHeader(line)?.path;
      const path = headerPath ?? (includeMoveTo ? readApplyPatchMoveHeader(line) : null);
      if (path && record(path)) limitReached = true;
    }
  }
}
export function readApplyPatchDisplayPaths(
  patchText: string,
  options: ReadApplyPatchDisplayPathsOptions = {}
): string[] {
  return readApplyPatchPaths(patchText, {
    ...options,
    requireEnvelope: true,
    includeMoveTo: false,
    unique: false,
  });
}
