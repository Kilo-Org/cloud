import { toolExecutionStatusSchema } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';

/**
 * Reader schemas for the payloads stored in `ingest_items.item_data`.
 *
 * These are intentionally permissive on absent optional fields so the same
 * stored row is interpreted consistently by metrics, live summaries, and
 * completion attention. Unknown extra keys are stripped and tolerated.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A JSON object record. Uses a predicate instead of `z.record` so reading a
 * stored tool input never enumerates a caller-provided proxy/object.
 */
const storedRecordSchema = z.custom<Record<string, unknown>>(isRecord, {
  message: 'Expected a record',
});

export const storedKiloMetaSchema = z.object({
  platform: z.string(),
  orgId: z.string().optional(),
});

export const storedSessionSchema = z.object({
  time: z.object({
    created: z.number(),
    updated: z.number(),
  }),
});

export const storedUserMessageSchema = z.object({
  role: z.literal('user'),
  time: z.object({
    created: z.number(),
  }),
});

export const storedAssistantErrorSchema = z.object({
  name: z.string().min(1),
});

export const storedTokenUsageSchema = z.object({
  input: z.number().optional(),
  output: z.number().optional(),
  reasoning: z.number().optional(),
  cache: z
    .object({
      read: z.number().optional(),
      write: z.number().optional(),
    })
    .optional(),
});

export const storedAssistantMessageSchema = z.object({
  id: z.string().min(1).optional(),
  role: z.literal('assistant'),
  time: z
    .object({
      created: z.number().optional(),
      completed: z.number().optional(),
    })
    .optional(),
  tokens: storedTokenUsageSchema.optional(),
  cost: z.number().optional(),
  error: storedAssistantErrorSchema.optional(),
});

export const storedToolStateSchema = z.object({
  status: toolExecutionStatusSchema,
  input: storedRecordSchema.optional(),
});

export const storedToolPartSchema = z.object({
  type: z.literal('tool'),
  tool: z.string(),
  state: storedToolStateSchema,
});

export const storedCompactionPartSchema = z.object({
  type: z.literal('compaction'),
  auto: z.boolean(),
});

export const storedTextPartSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
});

/**
 * The raw assistant error carried by a stored message, without validating it.
 * Callers that need lazy validation can collect this and parse the error with
 * `storedAssistantErrorSchema` only when the error is actually consumed.
 */
export function storedAssistantMessageError(data: unknown): unknown {
  if (!isRecord(data) || data.role !== 'assistant') return undefined;
  return data.error;
}
