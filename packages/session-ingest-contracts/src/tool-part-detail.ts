import { z } from 'zod';
import { storedSessionIdSchema } from './kilo-session-id';
import { kilo2ConversationSourceSchema } from './kilo2-conversation';

const nativeId = z.string().min(1).max(256);

/**
 * Tool-part detail lookup fields shared by the client SDK, the worker router,
 * and the Durable Object. Callers compose their own addressing and authorization
 * fields (client `sessionId`, router `organizationId`, DO
 * `expectedRootKiloSessionId`) onto this contract so a request field cannot drift.
 */
export const toolPartDetailRequestSchema = z.object({
  kiloSessionId: storedSessionIdSchema.optional(),
  messageId: nativeId,
  partId: nativeId,
  /** Native v2 tool entries are addressed by call ID inside their message. */
  callId: nativeId.optional(),
});
export type ToolPartDetailRequest = z.infer<typeof toolPartDetailRequestSchema>;

/** Response wire contract shared by the worker and the SDK client. */
export const cloudToolPartDetailWireSchema = z.union([
  z.object({
    kind: z.literal('found'),
    source: z.object({ version: z.literal('v1') }),
    revision: z.number().int().nonnegative(),
    part: z.unknown(),
  }),
  z.object({
    kind: z.literal('found'),
    source: kilo2ConversationSourceSchema,
    revision: z.number().int().nonnegative(),
    message: z.unknown(),
    parentID: z.string().optional(),
  }),
  z.object({ kind: z.literal('not_found') }),
  z.object({ kind: z.literal('too_large'), bytes: z.number().int().nonnegative() }),
]);
export type CloudToolPartDetailWire = z.infer<typeof cloudToolPartDetailWireSchema>;
