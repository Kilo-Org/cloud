import { z } from 'zod';

/**
 * Canonical wire contract for the Cloud Agent tool display projection.
 *
 * History pages and replay can carry completed tools as bounded previews
 * instead of complete bodies. A projected tool has a `cloudDetail` marker that
 * tells clients the call was shortened and can be read in full through the
 * separately authorized tool-detail read. The marker is a lookup hint, never
 * permission to read the detail.
 */
export const TOOL_DISPLAY_PROJECTION_VERSION = 1;

export const TOOL_DETAIL_MARKER_FIELD = 'cloudDetail';

export const toolDisplayModeSchema = z.enum(['full', 'preview']);
export type ToolDisplayMode = z.infer<typeof toolDisplayModeSchema>;

export const toolDetailMarkerSchema = z.object({
  version: z.literal(TOOL_DISPLAY_PROJECTION_VERSION),
  /** The stored row's mutation cursor; a newer revision invalidates fetched details. */
  revision: z.number().int().nonnegative(),
  /** Bounded list of shortened fields, as dotted paths such as `output` or `input.content`. */
  omitted: z.array(z.string()),
  /** Total number of shortened fields, which can exceed `omitted.length`. */
  omittedCount: z.number().int().nonnegative(),
  /** Complete UTF-8 size of the shortened values. */
  omittedBytes: z.number().int().nonnegative(),
  /** Small values derived from shortened fields that collapsed tool rows need. */
  summary: z
    .object({
      paths: z.array(z.string()).optional(),
      /**
       * Present when `paths` came from the canonical display scan, which
       * already excludes `*** Move to:` destinations. Absent on legacy
       * summaries that may still include them.
       */
      pathsExcludeMoveTo: z.literal(true).optional(),
    })
    .optional(),
});
export type ToolDetailMarker = z.infer<typeof toolDetailMarkerSchema>;

/** Returns the preview marker of a tool part, or `undefined` for complete data. */
export function readToolDetailMarker(part: unknown): ToolDetailMarker | undefined {
  if (typeof part !== 'object' || part === null) return undefined;
  const marker: unknown = Reflect.get(part, TOOL_DETAIL_MARKER_FIELD);
  // Only a non-null plain object can carry a marker; skipping the schema for
  // every absent or primitive marker avoids a failing parse per part update.
  if (typeof marker !== 'object' || marker === null || Array.isArray(marker)) return undefined;
  const parsed = toolDetailMarkerSchema.safeParse(marker);
  return parsed.success ? parsed.data : undefined;
}
