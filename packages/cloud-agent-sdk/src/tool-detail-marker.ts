import { z } from 'zod';
import type { Part } from './types';
import { toolStateOf } from './part-utils';

/**
 * Client side of the Cloud Agent tool display projection
 * (`services/cloud-agent-next/src/shared/tool-display-projection.ts`).
 *
 * History pages and replay can carry completed tools as bounded previews.
 * A preview has a `cloudDetail` marker. The marker is a lookup hint for the
 * separately authorized detail read, never permission to read it.
 */
export type ToolDisplayMode = 'full' | 'preview';

export const TOOL_DETAIL_MARKER_FIELD = 'cloudDetail';

export const toolDetailMarkerSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  omitted: z.array(z.string()),
  omittedCount: z.number().int().nonnegative(),
  omittedBytes: z.number().int().nonnegative(),
  summary: z.object({ paths: z.array(z.string()).optional() }).optional(),
});
export type ToolDetailMarker = z.infer<typeof toolDetailMarkerSchema>;

/** Returns the preview marker of a tool part, or `undefined` for complete data. */
export function readToolDetailMarker(part: unknown): ToolDetailMarker | undefined {
  if (typeof part !== 'object' || part === null) return undefined;
  const marker = Reflect.get(part, TOOL_DETAIL_MARKER_FIELD);
  // Only a non-null plain object can carry a marker; skipping the schema for
  // every absent or primitive marker avoids a failing parse per part update.
  if (typeof marker !== 'object' || marker === null || Array.isArray(marker)) return undefined;
  const parsed = toolDetailMarkerSchema.safeParse(marker);
  return parsed.success ? parsed.data : undefined;
}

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
