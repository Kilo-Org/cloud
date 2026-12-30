import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { readToolDetailMarker } from '@kilocode/cloud-agent-sdk/tool-part-detail';
import { readApplyPatchMoveHeader } from '@kilocode/session-ingest-contracts';

import { toolInputFields } from './tool-input-fields';

/**
 * File paths for a previewed patch whose input was shortened. The detail
 * marker summary comes from the server header scan, which includes
 * `*** Move to:` destinations; a moved file is still one patched file, so
 * drop destinations that remain visible in the shortened input.
 */
export function markerPatchFilePaths(
  part: ToolPart,
  patchTextOverride?: string
): string[] | undefined {
  const paths = readToolDetailMarker(part)?.summary?.paths;
  if (!paths || paths.length === 0) {
    return paths;
  }
  const patchText = patchTextOverride ?? toolInputFields(part).patchText;
  if (!patchText) {
    return paths;
  }
  const moveDestinations = new Set<string>();
  for (const line of patchText.split('\n')) {
    const destination = readApplyPatchMoveHeader(line);
    if (destination) {
      moveDestinations.add(destination);
    }
  }
  if (moveDestinations.size === 0) {
    return paths;
  }
  return paths.filter(path => !moveDestinations.has(path));
}
