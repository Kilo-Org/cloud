import { z } from 'zod';
import { sdkAssistantErrorSchema } from './rpc-contract';

/**
 * Canonical schemas for the JSON stored in `item_data` for session ingest items.
 * Every reader that interprets a stored row uses these definitions so tolerance
 * for omitted fields, malformed payloads, and SDK error contracts cannot drift
 * between metrics, live summary, and attention.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const STORED_TOOL_STATUSES = ['pending', 'running', 'completed', 'error'] as const;

export const storedToolStatusSchema = z.enum(STORED_TOOL_STATUSES);

export type StoredToolStatus = z.infer<typeof storedToolStatusSchema>;

/**
 * A tool input is any plain record. A custom predicate rather than `z.record`
 * keeps validation from enumerating or cloning the input object.
 */
export const storedToolInputSchema = z.custom<Record<string, unknown>>(isRecord);

/** The empty input a stored tool state with an omitted input contributes. */
export const EMPTY_STORED_TOOL_INPUT: Record<string, unknown> = Object.freeze({});

export const storedToolStateSchema = z.object({
  status: storedToolStatusSchema,
  input: storedToolInputSchema.optional(),
});

export type StoredToolState = z.infer<typeof storedToolStateSchema>;

/** The input of a parsed tool state, treating an omitted input as an empty record. */
export function storedToolStateInput(state: StoredToolState): Record<string, unknown> {
  return state.input ?? EMPTY_STORED_TOOL_INPUT;
}

export const storedToolPartSchema = z.object({
  type: z.literal('tool'),
  tool: z.string(),
  state: storedToolStateSchema,
});

export type StoredToolPart = z.infer<typeof storedToolPartSchema>;

/** Assistant errors use the canonical SDK error contract everywhere they are read. */
export const storedAssistantErrorSchema = sdkAssistantErrorSchema;

export type StoredAssistantError = z.infer<typeof storedAssistantErrorSchema>;

export const storedUserMessageSchema = z.object({
  role: z.literal('user'),
  time: z.object({
    created: z.number(),
  }),
});

export type StoredUserMessage = z.infer<typeof storedUserMessageSchema>;

export const storedAssistantMessageSchema = z.object({
  role: z.literal('assistant'),
  time: z.object({
    created: z.number(),
    completed: z.number().optional(),
  }),
  tokens: z.object({
    input: z.number(),
    output: z.number(),
    reasoning: z.number(),
    cache: z.object({
      read: z.number(),
      write: z.number(),
    }),
  }),
  cost: z.number(),
});

export type StoredAssistantMessage = z.infer<typeof storedAssistantMessageSchema>;

/** An assistant message that has finished its turn (`time.completed` is set). */
export const storedCompletedAssistantMessageSchema = z.object({
  id: z.string().min(1),
  role: z.literal('assistant'),
  time: z.object({ completed: z.number() }),
});

export type StoredCompletedAssistantMessage = z.infer<typeof storedCompletedAssistantMessageSchema>;

export const storedTextPartSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
});

export type StoredTextPart = z.infer<typeof storedTextPartSchema>;

export const storedCompactionPartSchema = z.object({
  type: z.literal('compaction'),
  auto: z.boolean(),
});

export type StoredCompactionPart = z.infer<typeof storedCompactionPartSchema>;
