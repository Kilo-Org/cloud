import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { readToolDetailMarker } from '@kilocode/cloud-agent-sdk/tool-part-detail';
import { readApplyPatchMoveHeader, readApplyPatchPaths } from '@kilocode/session-ingest-contracts';

import { toolInputFields } from './tool-input-fields';

export function markerPatchFilePaths(
  part: ToolPart,
  patchTextOverride?: string
): string[] | undefined {
  const paths = readToolDetailMarker(part)?.summary?.paths;
  const patchText = patchTextOverride ?? toolInputFields(part).patchText;
  if (!paths?.length || !patchText) {
    return paths;
  }
  const moveDestinations = new Set(
    patchText.split('\n').flatMap(line => readApplyPatchMoveHeader(line) ?? [])
  );
  if (moveDestinations.size === 0) {
    return paths;
  }
  const patchedSources = new Set(
    readApplyPatchPaths(patchText, { requireEnvelope: false, includeMoveTo: false })
  );
  return paths.filter(path => !moveDestinations.has(path) || patchedSources.has(path));
}
