import * as z from 'zod';

// KV cache keys shared by the auto-routing worker and the benchmark replay
// harness, so snapshot validation cannot drift from production reads.
export const MODEL_CAPABILITIES_KV_KEY = 'model_capabilities_v2';
export const CLASSIFIER_MODEL_CONFIG_KEY = 'classifier_model';

// One row in the model-capabilities KV union, keyed by `openrouter_id`.
// `isActive` may be absent on older rows and is normalized to null by the
// worker; `absent: true` is a tombstone for an id with no `model_stats` row.
export const ModelCapabilitiesCacheRowSchema = z.object({
  inputModalities: z.array(z.string()),
  contextLength: z.number().nullable(),
  isActive: z.boolean().nullable().optional(),
  absent: z.boolean().optional(),
});
export type ModelCapabilitiesCacheRow = z.infer<typeof ModelCapabilitiesCacheRowSchema>;
