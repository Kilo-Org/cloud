import { z } from 'zod';
import { kilo2ConversationSourceSchema } from './kilo2-conversation';
import { sessionIdSchema } from './rpc-contract';

const nativeId = z.string().min(1).max(256);

/**
 * Selector shared by client requests, worker DO reads, and scoped authority
 * validation. Callers add their own scope fields around this shape.
 */
export const toolPartDetailSelectorSchema = z.object({
  kiloSessionId: sessionIdSchema.optional(),
  messageId: nativeId,
  partId: nativeId,
  /** Native v2 tool entries are addressed by call ID inside their message. */
  callId: nativeId.optional(),
});
export type ToolPartDetailSelector = z.infer<typeof toolPartDetailSelectorSchema>;

export const toolPartDetailWireSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('found'),
    source: z.union([z.object({ version: z.literal('v1') }), kilo2ConversationSourceSchema]),
    revision: z.number().int().nonnegative(),
    part: z.unknown().optional(),
    message: z.unknown().optional(),
    parentID: z.string().optional(),
  }),
  z.object({ kind: z.literal('not_found') }),
  z.object({ kind: z.literal('too_large'), bytes: z.number().int().nonnegative() }),
]);
export type ToolPartDetailWire = z.infer<typeof toolPartDetailWireSchema>;
