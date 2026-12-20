import { readToolDetailMarker } from '@kilocode/session-ingest-contracts';
import type { Part } from './types';
import { toolStateOf } from './part-utils';

/**
 * Client side of the Cloud Agent tool display projection. The marker contract
 * is owned by `@kilocode/session-ingest-contracts` so the agent worker producer
 * and this client consumer share one definition.
 */
export {
  readToolDetailMarker,
  TOOL_DETAIL_MARKER_FIELD,
  TOOL_DISPLAY_PROJECTION_VERSION,
  toolDetailMarkerSchema,
  toolDisplayModeSchema,
  type ToolDetailMarker,
  type ToolDisplayMode,
} from '@kilocode/session-ingest-contracts';

function settledToolState(part: Part) {
  if (part.type !== 'tool') return undefined;
  const state = toolStateOf(part);
  if (state === null || state.status !== 'completed') return undefined;
  return state;
}

/**
 * True when `incoming` is a preview of the same settled tool call that
 * `existing` already holds in full. Slim replay must not replace richer data
 * for the same call; a different or newer call, or any complete update, does.
 */
export function isPreviewOfStoredTool(existing: Part, incoming: Part): boolean {
  if (incoming.type !== 'tool' || existing.type !== 'tool') return false;
  if (readToolDetailMarker(incoming) === undefined || readToolDetailMarker(existing) !== undefined)
    return false;
  const incomingState = settledToolState(incoming);
  if (incomingState === undefined) return false;
  const existingState = settledToolState(existing);
  return (
    existingState !== undefined &&
    incoming.callID === existing.callID &&
    incomingState.time?.start === existingState.time?.start &&
    incomingState.time?.end === existingState.time?.end
  );
}
