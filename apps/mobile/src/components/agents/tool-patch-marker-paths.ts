import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { readToolDetailMarker } from '@kilocode/cloud-agent-sdk/tool-part-detail';
import {
  readApplyPatchFileHeader,
  readApplyPatchMoveHeader,
} from '@kilocode/session-ingest-contracts';

import { toolInputFields } from './tool-input-fields';

/**
 * File paths for a previewed patch whose input was shortened. The detail
 * marker summary from older revisions may include `*** Move to:`
 * destinations; a moved file is still one patched file, so drop destinations
 * that remain visible in the shortened input unless the destination is also
 * an explicit file header.
 */
export function markerPatchFilePaths(
  part: ToolPart,
  patchTextOverride?: string
): string[] | undefined {
  const summary = readToolDetailMarker(part)?.summary;
  const paths = summary?.paths;
  if (!summary || !paths || paths.length === 0) {
    return paths;
  }
  if (summary.pathsExcludeMoveTo) {
    return paths;
  }
  const patchText = patchTextOverride ?? toolInputFields(part).patchText;
  if (!patchText) {
    return paths;
  }
  const moveDestinations = new Set<string>();
  const fileHeaders = new Set<string>();
  const lines = patchText.split('\n');
  // The previewed input can be cut mid-line. The final unterminated line may be
  // a partial header, so it must not count as an explicit file header.
  const completeLines = patchText.endsWith('\n') ? lines : lines.slice(0, -1);
  for (const line of completeLines) {
    const destination = readApplyPatchMoveHeader(line);
    if (destination) {
      moveDestinations.add(destination);
    }
    const header = readApplyPatchFileHeader(line);
    if (header) {
      fileHeaders.add(header.path);
    }
  }
  if (moveDestinations.size === 0) {
    return paths;
  }
  return paths.filter(path => !moveDestinations.has(path) || fileHeaders.has(path));
}
