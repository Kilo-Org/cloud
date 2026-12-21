import * as z from 'zod';

// Persisted KV key for the model capability cache. Both the routing worker and
// the benchmark snapshot validator read this key, so the contract lives here
// and the stored format (a JSON object keyed by `openrouter_id`) stays stable.
export const MODEL_CAPABILITIES_KV_KEY = 'model_capabilities_v2';

// Capability row persisted in `MODEL_CAPABILITIES_KV_KEY`. `isActive` may be
// absent or null (normalized to null in memory); `absent: true` is the only
// tombstone marker for an id with no `model_stats` row.
export const ModelCapabilitiesCacheRowSchema = z.object({
  inputModalities: z.array(z.string()),
  contextLength: z.number().nullable(),
  isActive: z.boolean().nullable().optional(),
  absent: z.boolean().optional(),
});
export type ModelCapabilitiesCacheRow = z.infer<typeof ModelCapabilitiesCacheRowSchema>;

export type ModelCapabilitiesCacheValue = Record<string, ModelCapabilitiesCacheRow>;

// Validates a parsed cache value without normalizing it, so callers can apply
// their own storage representation (for example a null-prototype union) while
// sharing one definition of a well-formed cache. Malformed rows, empty model
// ids, and non-object values are rejected.
export function isModelCapabilitiesCacheValue(
  value: unknown
): value is ModelCapabilitiesCacheValue {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  for (const [id, row] of Object.entries(value as Record<string, unknown>)) {
    if (id.length === 0) return false;
    if (!ModelCapabilitiesCacheRowSchema.safeParse(row).success) return false;
  }
  return true;
}
